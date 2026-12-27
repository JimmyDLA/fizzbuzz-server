import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { isFiniteInt } from "../security/numbers";
import { SlidingWindowCounter } from "../security/slidingWindow";
import { PERFECTION_SHAPE_COUNT, TAP_WINDOW_MS, readSecurityConfig } from "../security/securityConfig";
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

export class Perfection implements IMiniGame {
  private winnerId: string | null = null;
  private winningTeam: 0 | 1 | null = null;
  private shapes: number[] = [];
  private placed = new Map<string, Set<number>>();
  private finishedIds = new Set<string>();
  private placeRate = new SlidingWindowCounter(
    TAP_WINDOW_MS,
    readSecurityConfig().maxPlacesPerSecond,
  );

  onInit(state: LobbyState): void {
    this.winnerId = null;
    this.winningTeam = null;
    this.placed.clear();
    this.finishedIds.clear();
    this.placeRate.clear();

    // Generate a randomized layout of 16 shapes (indices 0 to 15)
    this.shapes = Array.from({ length: PERFECTION_SHAPE_COUNT }, (_, i) => i);
    for (let i = this.shapes.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.shapes[i], this.shapes[j]] = [this.shapes[j], this.shapes[i]];
    }

    const gameData = {
      finished: false,
      winnerId: null as string | null,
      shapes: this.shapes,
      finishedPlayerIds: [] as string[],
    };

    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0; // tracks number of correctly placed shapes
        p.gameData = JSON.stringify(gameData);
        this.placed.set(id, new Set());
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (this.winnerId || this.winningTeam !== null) return;
    if (!message || typeof message !== "object") return;
    if (message.action !== "place") return;
    if (this.finishedIds.has(client.sessionId)) return;

    const p = state.players.get(client.sessionId);
    if (!p || !state.selectedPlayers.includes(client.sessionId)) return;

    const shapeId = readShapeId(message);
    if (shapeId === undefined) return;

    const already = this.placed.get(client.sessionId) ?? new Set<number>();
    if (shapeId !== null && already.has(shapeId)) return;
    if (!this.placeRate.tryHit(client.sessionId)) return;

    if (shapeId !== null) already.add(shapeId);
    this.placed.set(client.sessionId, already);

    // Increment progress from the server count, never from a client score.
    p.gameScore = Math.min(PERFECTION_SHAPE_COUNT, (p.gameScore || 0) + 1);

    const ids = connectedSelectedIds(state);
    const is2v2 = is2v2Round(state, ids);

    // Check if finished
    if (p.gameScore >= PERFECTION_SHAPE_COUNT) {
      this.finishedIds.add(client.sessionId);
      if (is2v2) {
        this.syncFinished(state, false);
        const mate = teammateOf(ids, client.sessionId);
        if (mate && this.finishedIds.has(mate)) {
          this.winningTeam = ids[0] === client.sessionId || ids[1] === client.sessionId ? 0 : 1;
          this.syncFinished(state, true);
          state.timer = 1;
        }
        return;
      }

      this.winnerId = client.sessionId;

      // Set finished state for all players
      state.selectedPlayers.forEach(id => {
        const player = state.players.get(id);
        if (player) {
          player.gameData = JSON.stringify({
            finished: true,
            winnerId: this.winnerId,
            shapes: this.shapes,
            finishedPlayerIds: this.finishedPlayerIds(),
          });
        }
      });

      // Terminate play immediately
      state.timer = 1;
    }
  }

  onTick(state: LobbyState): void {
    // No tick logic needed
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.placed.delete(sessionId);
    this.finishedIds.delete(sessionId);
    this.placeRate.forget(sessionId);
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
    let winners: string[] = [];
    let tiedIds: string[] = [];
    const ids = connectedSelectedIds(state);
    const is2v2 = is2v2Round(state, ids);
    const scoreOf = (id: string) => state.players.get(id)?.gameScore || 0;

    if (is2v2) {
      const team1Done = this.winningTeam === 0 || team1Ids(ids).every(id => this.finishedIds.has(id) || scoreOf(id) >= PERFECTION_SHAPE_COUNT);
      const team2Done = this.winningTeam === 1 || team2Ids(ids).every(id => this.finishedIds.has(id) || scoreOf(id) >= PERFECTION_SHAPE_COUNT);
      const t1Score = scoreOf(ids[0]) + scoreOf(ids[1]);
      const t2Score = scoreOf(ids[2]) + scoreOf(ids[3]);

      if (team1Done && !team2Done) {
        winners = [...team1Ids(ids)];
      } else if (team2Done && !team1Done) {
        winners = [...team2Ids(ids)];
      } else if (team1Done && team2Done) {
        winners = [...ids];
        tiedIds = [...ids];
      } else {
        const decided = decideHigherTeamScore(ids, t1Score, t2Score);
        winners = decided.winners;
        tiedIds = decided.tiedIds;
      }

      writeRoundOutcome(state, ids, winners);
      write2v2Result(state, {
        type: "leaderboard",
        title: "Perfection Placement Results",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `${t1Score} Matched`,
        team2ScoreLabel: `${t2Score} Matched`,
        winners,
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = scoreOf(id);
          return { scoreValue, scoreLabel: `${scoreValue} Matched` };
        }),
      });
    } else {
      if (this.winnerId) {
        winners = [this.winnerId];
      } else {
        // Timeout fallback: find who matched the most shapes
        let maxScore = 0;
        ids.forEach(id => {
          const p = state.players.get(id);
          if (p && p.gameScore > maxScore) {
            maxScore = p.gameScore;
          }
        });

        if (maxScore > 0) {
          ids.forEach(id => {
            const p = state.players.get(id);
            if (p && p.gameScore === maxScore) {
              winners.push(id);
            }
          });
          if (winners.length > 1) tiedIds = [...winners];
        }
      }

      writeRoundOutcome(state, ids, winners);

      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        const score = p?.gameScore || 0;
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue: score,
          scoreLabel: `${score} Matched`,
          isWinner: winners.includes(id)
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Perfection Placement Results",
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

  private finishedPlayerIds(): string[] {
    return [...this.finishedIds];
  }

  private syncFinished(state: LobbyState, roundFinished: boolean): void {
    const finishedPlayerIds = this.finishedPlayerIds();
    state.selectedPlayers.forEach(id => {
      const player = state.players.get(id);
      if (!player) return;
      let prev: Record<string, unknown> = {};
      try { prev = JSON.parse(player.gameData); } catch (e) { }
      player.gameData = JSON.stringify({
        ...prev,
        finished: roundFinished,
        winnerId: null,
        shapes: this.shapes,
        finishedPlayerIds,
      });
    });
  }
}

/** `null` means the client omitted a shape id (legacy place). `undefined` means reject. */
function readShapeId(message: { shapeId?: unknown; shapeIndex?: unknown; index?: unknown }): number | null | undefined {
  const raw = message.shapeId ?? message.shapeIndex ?? message.index;
  if (raw === undefined) return null;
  if (!isFiniteInt(raw) || raw < 0 || raw >= PERFECTION_SHAPE_COUNT) return undefined;
  return raw;
}
