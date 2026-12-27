import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { isFiniteNumber } from "../security/numbers";
import {
  SCREEN_PAINT_FINISH_COVERAGE,
  SCREEN_PAINT_MAX_COVERAGE_PER_SEC,
  SCREEN_PAINT_MAX_JUMP,
  SCREEN_PAINT_MIN_FINISH_MS,
} from "../security/securityConfig";
import {
  connectedSelectedIds,
  decideHigherTeamScore,
  is2v2Round,
  memberScoresOf,
  team1Ids,
  team2Ids,
  teammateOf,
  write2v2Result,
  writeRoundOutcome,
} from "./team2v2";

interface PaintProgress {
  coverage: number;
  updatedAt: number;
}

export class ScreenPainting implements IMiniGame {
  private winnerId: string | null = null;
  private winningTeam: 0 | 1 | null = null;
  private startedAt = 0;
  private progress = new Map<string, PaintProgress>();
  private finishedIds = new Set<string>();

  onInit(state: LobbyState): void {
    this.winnerId = null;
    this.winningTeam = null;
    this.startedAt = Date.now();
    this.progress.clear();
    this.finishedIds.clear();
    let colorIndex = 0;
    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0;
        p.gameData = JSON.stringify({ finished: false, colorIndex: colorIndex % 7 });
        this.progress.set(id, { coverage: 0, updatedAt: this.startedAt });
        colorIndex++;
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || typeof message !== "object") return;
    if (!state.selectedPlayers.includes(client.sessionId)) return;

    const ids = connectedSelectedIds(state);
    const is2v2 = is2v2Round(state, ids);

    if (message.action === "progress") {
      const p = state.players.get(client.sessionId);
      if (!p) return;
      if (this.winnerId || this.winningTeam !== null) return;
      if (this.finishedIds.has(client.sessionId)) return;
      const coverage = this.acceptCoverage(client.sessionId, message.coverage);
      if (coverage === null) return;
      p.gameScore = coverage;
    }

    if (message.action === "finished") {
      if (is2v2) {
        this.finish2v2(client.sessionId, state, ids);
        return;
      }
      if (this.winnerId) return;
      if (!this.canFinish(client.sessionId)) return;
      this.winnerId = client.sessionId;

      // Update all selected players' game data to mark game as finished and specify the winner
      state.selectedPlayers.forEach(id => {
        const player = state.players.get(id);
        if (player) {
          if (id === client.sessionId) {
            player.gameScore = 100;
          }
          player.gameData = JSON.stringify({ finished: true, winnerId: client.sessionId });
        }
      });

      // End game immediately
      state.timer = 1;
    }
  }

  onTick(state: LobbyState): void {
    // No tick logic needed for now
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.progress.delete(sessionId);
    this.finishedIds.delete(sessionId);
    if (this.winnerId === sessionId) {
      this.winnerId = null;
    }
    if (this.winningTeam !== null) {
      const ids = state.selectedPlayers.toArray();
      const team = this.winningTeam === 0 ? [ids[0], ids[1]] : [ids[2], ids[3]];
      if (team.includes(sessionId)) this.winningTeam = null;
    }
  }

  onEnd(state: LobbyState): GameResult {
    state.lastWinners.clear();
    state.lastLosers.clear();

    const ids = connectedSelectedIds(state);

    let tiedIds: string[] = [];
    const is2v2 = is2v2Round(state, ids);
    const coverageOf = (id: string) => Math.min(100, Math.max(0, state.players.get(id)?.gameScore || 0));

    if (is2v2) {
      const team1Done = this.winningTeam === 0 || team1Ids(ids).every(id => this.finishedIds.has(id));
      const team2Done = this.winningTeam === 1 || team2Ids(ids).every(id => this.finishedIds.has(id));
      const t1Score = coverageOf(ids[0]) + coverageOf(ids[1]);
      const t2Score = coverageOf(ids[2]) + coverageOf(ids[3]);

      if (team1Done && !team2Done) {
        writeRoundOutcome(state, ids, [...team1Ids(ids)]);
      } else if (team2Done && !team1Done) {
        writeRoundOutcome(state, ids, [...team2Ids(ids)]);
      } else if (team1Done && team2Done) {
        writeRoundOutcome(state, ids, [...ids]);
        tiedIds = [...ids];
      } else {
        const decided = decideHigherTeamScore(ids, t1Score, t2Score);
        tiedIds = decided.tiedIds;
        writeRoundOutcome(state, ids, decided.winners);
      }

      write2v2Result(state, {
        type: "leaderboard",
        title: "Painting Race Results",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `${t1Score}% Painted`,
        team2ScoreLabel: `${t2Score}% Painted`,
        winners: state.lastWinners.toArray(),
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = coverageOf(id);
          return { scoreValue, scoreLabel: `${scoreValue}%` };
        }),
      });
    } else if (this.winnerId) {
      state.lastWinners.push(this.winnerId);

      ids.forEach(id => {
        if (id !== this.winnerId) {
          state.lastLosers.push(id);
        }
      });
    } else {
      // Timeout - find player with highest coverage.
      // A tie keeps the first id in selectedPlayers (strict >), not every tied player.
      let highestCoverage = -1;
      let topPlayerId: string | null = null;
      ids.forEach(id => {
        const p = state.players.get(id);
        const score = p?.gameScore || 0;
        if (score > highestCoverage) {
          highestCoverage = score;
          topPlayerId = id;
        }
      });

      if (highestCoverage > 0) {
        const tied = ids.filter(id => (state.players.get(id)?.gameScore || 0) === highestCoverage);
        if (tied.length > 1) tiedIds = tied;
      }

      if (topPlayerId && highestCoverage > 0) {
        this.winnerId = topPlayerId;
        state.lastWinners.push(topPlayerId);

        ids.forEach(id => {
          if (id !== topPlayerId) {
            state.lastLosers.push(id);
          }
        });
      } else {
        // Everyone loses
        ids.forEach(id => {
          state.lastLosers.push(id);
        });
      }
    }

    if (!is2v2) {
      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        const isWinner = id === this.winnerId;
        const coveragePct = Math.min(100, Math.max(0, p?.gameScore || 0));
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue: coveragePct,
          scoreLabel: `${coveragePct}% Painted`,
          isWinner
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Painting Race Results",
        leaderboard
      });
    }

    const actionScores: Record<string, number> = {};
    ids.forEach(id => {
      actionScores[id] = state.players.get(id)?.gameScore || 0;
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
  }

  private finish2v2(sessionId: string, state: LobbyState, ids: string[]): void {
    if (this.winningTeam !== null) return;
    if (this.finishedIds.has(sessionId)) return;
    if (!this.canFinish(sessionId)) return;

    this.finishedIds.add(sessionId);
    const player = state.players.get(sessionId);
    if (player) {
      player.gameScore = 100;
      let prev: Record<string, unknown> = {};
      try { prev = JSON.parse(player.gameData); } catch (e) { }
      player.gameData = JSON.stringify({ ...prev, finished: true });
    }
    this.progress.set(sessionId, { coverage: 100, updatedAt: Date.now() });

    const mate = teammateOf(ids, sessionId);
    if (mate && this.finishedIds.has(mate)) {
      this.winningTeam = ids[0] === sessionId || ids[1] === sessionId ? 0 : 1;
      state.timer = 1;
    }
  }

  private acceptCoverage(sessionId: string, raw: unknown): number | null {
    if (!isFiniteNumber(raw) || raw < 0 || raw > 100) return null;
    const now = Date.now();
    const previous = this.progress.get(sessionId) ?? { coverage: 0, updatedAt: this.startedAt || now };
    if (raw + 0.001 < previous.coverage) {
      // Coverage is paint on the canvas. A drop is ignored rather than trusted.
      return previous.coverage;
    }
    const elapsedMs = Math.max(0, now - previous.updatedAt);
    const maxGain = SCREEN_PAINT_MAX_JUMP + (elapsedMs / 1000) * SCREEN_PAINT_MAX_COVERAGE_PER_SEC;
    if (raw - previous.coverage > maxGain) return null;
    this.progress.set(sessionId, { coverage: raw, updatedAt: now });
    return raw;
  }

  private canFinish(sessionId: string): boolean {
    if (this.startedAt <= 0) return false;
    if (Date.now() - this.startedAt < SCREEN_PAINT_MIN_FINISH_MS) return false;
    const recorded = this.progress.get(sessionId);
    return !!recorded && recorded.coverage >= SCREEN_PAINT_FINISH_COVERAGE;
  }
}
