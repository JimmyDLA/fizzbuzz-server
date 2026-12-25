import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { isFiniteNumber } from "../security/numbers";
import { SlidingWindowCounter } from "../security/slidingWindow";
import { TAP_WINDOW_MS, readSecurityConfig } from "../security/securityConfig";
import { TapRateLimiter } from "../security/tapRate";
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

const TARGET_SIZE = 100;
const PUMP_AMOUNT = 4;
const DEFLATE_AMOUNT = 6;

export class BalloonInflate implements IMiniGame {
  private balloonSizes: Map<string, number> = new Map();
  private poppedIds: Set<string> = new Set();
  private winnerId: string | null = null;
  private winningTeam: 0 | 1 | null = null;
  private isEnded = false;
  private tapRate = new TapRateLimiter();
  private pumpRate = new SlidingWindowCounter(
    TAP_WINDOW_MS,
    readSecurityConfig().maxPumpsPerSecond,
  );

  onInit(state: LobbyState): void {
    this.balloonSizes.clear();
    this.poppedIds.clear();
    this.winnerId = null;
    this.winningTeam = null;
    this.isEnded = false;
    this.tapRate.reset();
    this.pumpRate.clear();

    state.selectedPlayers.forEach(id => {
      this.balloonSizes.set(id, 0);
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0;
        p.gameData = JSON.stringify({ size: 0, burst: false, poppedPlayerIds: [] });
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (this.isEnded) return;
    if (!message || typeof message !== "object") return;
    if (message.action !== "pump") return;
    if (!state.selectedPlayers.includes(client.sessionId)) return;
    if (this.poppedIds.has(client.sessionId)) return;
    if (!isPlausiblePumpPayload(message)) return;
    if (!this.tapRate.allow(client.sessionId)) return;
    if (!this.pumpRate.tryHit(client.sessionId)) return;

    if (message.action === "pump") {
      let currentSize = this.balloonSizes.get(client.sessionId) || 0;
      let pump = PUMP_AMOUNT;
      const p = state.players.get(client.sessionId);
      if (p && p.activeEffects) {
        try {
          const fx = JSON.parse(p.activeEffects);
          if (fx.turbo) pump = Math.round(PUMP_AMOUNT * 1.5);
        } catch (e) {}
      }
      currentSize += pump;

      const ids = connectedSelectedIds(state);
      const is2v2 = is2v2Round(state, ids);

      if (currentSize >= TARGET_SIZE) {
        currentSize = TARGET_SIZE;
        this.poppedIds.add(client.sessionId);
        if (is2v2) {
          const mate = teammateOf(ids, client.sessionId);
          if (mate && this.poppedIds.has(mate)) {
            this.winningTeam = ids[0] === client.sessionId || ids[1] === client.sessionId ? 0 : 1;
            this.isEnded = true;
            state.timer = 4; // 3-second delay for confetti animation before game ends
          }
        } else {
          this.winnerId = client.sessionId;
          this.isEnded = true;
          state.timer = 4; // 3-second delay for confetti animation before game ends
        }
      }

      this.balloonSizes.set(client.sessionId, currentSize);
      this.syncAll(state, client.sessionId, currentSize, currentSize >= TARGET_SIZE);
    }
  }

  onTick(state: LobbyState): void {
    if (this.isEnded) return;

    state.selectedPlayers.forEach(id => {
      if (this.poppedIds.has(id)) return;
      let size = this.balloonSizes.get(id) || 0;
      if (size > 0) {
        size -= DEFLATE_AMOUNT;
        if (size < 0) size = 0;
        this.balloonSizes.set(id, size);
        this.syncAll(state, id, size, false);
      }
    });
  }

  private poppedPlayerIds(): string[] {
    return [...this.poppedIds];
  }

  private syncAll(state: LobbyState, changedId: string, size: number, burst: boolean) {
    const poppedPlayerIds = this.poppedPlayerIds();
    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (!p) return;
      let prev: Record<string, unknown> = {};
      try { prev = JSON.parse(p.gameData); } catch (e) { }
      if (id === changedId) {
        p.gameData = JSON.stringify({ ...prev, size, burst, poppedPlayerIds });
      } else {
        p.gameData = JSON.stringify({ ...prev, poppedPlayerIds });
      }
    });
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.balloonSizes.delete(sessionId);
    this.poppedIds.delete(sessionId);
    this.tapRate.forget(sessionId);
    this.pumpRate.forget(sessionId);
    if (this.winnerId === sessionId) {
      this.winnerId = null;
      this.isEnded = false;
    }
    if (this.winningTeam !== null) {
      const ids = state.selectedPlayers.toArray();
      const team = this.winningTeam === 0 ? [ids[0], ids[1]] : [ids[2], ids[3]];
      if (team.includes(sessionId)) {
        this.winningTeam = null;
        this.isEnded = false;
      }
    }
  }

  onEnd(state: LobbyState): GameResult {
    state.lastWinners.clear();
    state.lastLosers.clear();
    let tiedIds: string[] = [];

    const ids = connectedSelectedIds(state);

    const results: { id: string, size: number }[] = [];

    ids.forEach(id => {
      const size = this.balloonSizes.get(id) || 0;
      results.push({ id, size });
    });

    let timeoutWinners: string[] = [];
    const is2v2 = is2v2Round(state, ids);
    const getSize = (id: string) => results.find(r => r.id === id)?.size || 0;
    const bothPopped = (pair: readonly [string, string]) => pair.every(id => this.poppedIds.has(id) || getSize(id) >= TARGET_SIZE);

    if (is2v2) {
      const team1Popped = bothPopped(team1Ids(ids));
      const team2Popped = bothPopped(team2Ids(ids));
      const t1Score = getSize(ids[0]) + getSize(ids[1]);
      const t2Score = getSize(ids[2]) + getSize(ids[3]);

      if (this.winningTeam === 0 || (team1Popped && !team2Popped)) {
        writeRoundOutcome(state, ids, [...team1Ids(ids)]);
        timeoutWinners.push(...team1Ids(ids));
      } else if (this.winningTeam === 1 || (team2Popped && !team1Popped)) {
        writeRoundOutcome(state, ids, [...team2Ids(ids)]);
        timeoutWinners.push(...team2Ids(ids));
      } else if (team1Popped && team2Popped) {
        writeRoundOutcome(state, ids, [...ids]);
        timeoutWinners.push(...ids);
        tiedIds = [...ids];
      } else {
        const decided = decideHigherTeamScore(ids, t1Score, t2Score);
        tiedIds = decided.tiedIds;
        writeRoundOutcome(state, ids, decided.winners);
        timeoutWinners.push(...decided.winners);
      }

      const team1Both = team1Popped || this.winningTeam === 0;
      const team2Both = team2Popped || this.winningTeam === 1;
      write2v2Result(state, {
        type: "leaderboard",
        title: "Balloon Sizes",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: team1Both ? "POPPED" : `${t1Score}%`,
        team2ScoreLabel: team2Both ? "POPPED" : `${t2Score}%`,
        winners: state.lastWinners.toArray(),
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = getSize(id);
          const popped = this.poppedIds.has(id) || scoreValue >= TARGET_SIZE;
          return { scoreValue, scoreLabel: popped ? "POPPED" : `${scoreValue}%` };
        }),
      });
    } else if (this.winnerId) {
      // Early burst win
      state.lastWinners.push(this.winnerId);

      results.forEach(l => {
        if (l.id !== this.winnerId) {
          state.lastLosers.push(l.id);
        }
      });
    } else {
      // Timeout win logic (biggest sizes win)
      results.sort((a, b) => b.size - a.size);
      const max = results[0]?.size ?? 0;

      if (max > 0) {
        const winners = results.filter(r => r.size === max);
        const losers = results.filter(r => r.size !== max);
        if (winners.length > 1) tiedIds = winners.map(w => w.id);

        winners.forEach(w => {
          state.lastWinners.push(w.id);
          timeoutWinners.push(w.id);
        });

        losers.forEach(l => {
          state.lastLosers.push(l.id);
        });
      } else {
        // Nobody pumped
        results.forEach(l => {
          state.lastLosers.push(l.id);
        });
      }
    }

    ids.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        let prev = {};
        try { prev = JSON.parse(p.gameData); } catch (e) { }
        p.gameData = JSON.stringify({
          ...prev,
          finished: true,
          winnerId: this.winnerId,
          timeoutWinners: timeoutWinners,
          poppedPlayerIds: this.poppedPlayerIds(),
        });
      }
    });

    if (!is2v2) {
      const leaderboard = results.map(r => {
        const p = state.players.get(r.id);
        const isWinner = state.lastWinners.includes(r.id);
        return {
          playerId: r.id,
          playerName: p?.name || "Unknown",
          scoreValue: r.size,
          scoreLabel: r.size >= 100 ? "POPPED" : `${r.size}%`,
          isWinner
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Balloon Sizes",
        leaderboard
      });
    }

    const actionScores: Record<string, number> = {};
    results.forEach(r => {
      actionScores[r.id] = r.size;
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
  }
}

function isPlausiblePumpPayload(message: { size?: unknown; pressure?: unknown; timestamp?: unknown }): boolean {
  if (message.size !== undefined && (!isFiniteNumber(message.size) || message.size < 0 || message.size > TARGET_SIZE)) {
    return false;
  }
  if (message.pressure !== undefined && (!isFiniteNumber(message.pressure) || message.pressure < 0 || message.pressure > 1_000)) {
    return false;
  }
  if (message.timestamp !== undefined && (!isFiniteNumber(message.timestamp) || message.timestamp < 0)) {
    return false;
  }
  return true;
}
