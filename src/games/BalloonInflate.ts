import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { isFiniteNumber } from "../security/numbers";
import { SlidingWindowCounter } from "../security/slidingWindow";
import { TAP_WINDOW_MS, readSecurityConfig } from "../security/securityConfig";
import { TapRateLimiter } from "../security/tapRate";

const TARGET_SIZE = 100;
const PUMP_AMOUNT = 4;
const DEFLATE_AMOUNT = 6;

export class BalloonInflate implements IMiniGame {
  private balloonSizes: Map<string, number> = new Map();
  private winnerId: string | null = null;
  private isEnded = false;
  private tapRate = new TapRateLimiter();
  private pumpRate = new SlidingWindowCounter(
    TAP_WINDOW_MS,
    readSecurityConfig().maxPumpsPerSecond,
  );

  onInit(state: LobbyState): void {
    this.balloonSizes.clear();
    this.winnerId = null;
    this.isEnded = false;
    this.tapRate.reset();
    this.pumpRate.clear();

    state.selectedPlayers.forEach(id => {
      this.balloonSizes.set(id, 0);
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0;
        p.gameData = JSON.stringify({ size: 0, burst: false });
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (this.isEnded) return;
    if (!message || typeof message !== "object") return;
    if (message.action !== "pump") return;
    if (!state.selectedPlayers.includes(client.sessionId)) return;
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

      if (currentSize >= TARGET_SIZE) {
        currentSize = TARGET_SIZE;
        this.winnerId = client.sessionId;
        this.isEnded = true;
        state.timer = 4; // 3-second delay for confetti animation before game ends
      }

      this.balloonSizes.set(client.sessionId, currentSize);
      this.syncState(client.sessionId, state, currentSize, currentSize >= TARGET_SIZE);
    }
  }

  onTick(state: LobbyState): void {
    if (this.isEnded) return;

    state.selectedPlayers.forEach(id => {
      let size = this.balloonSizes.get(id) || 0;
      if (size > 0) {
        size -= DEFLATE_AMOUNT;
        if (size < 0) size = 0;
        this.balloonSizes.set(id, size);
        this.syncState(id, state, size, false);
      }
    });
  }

  private syncState(id: string, state: LobbyState, size: number, burst: boolean) {
    const p = state.players.get(id);
    if (p) {
      let prev = {};
      try { prev = JSON.parse(p.gameData); } catch (e) { }
      p.gameData = JSON.stringify({ ...prev, size, burst });
    }
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.balloonSizes.delete(sessionId);
    this.tapRate.forget(sessionId);
    this.pumpRate.forget(sessionId);
    if (this.winnerId === sessionId) {
      this.winnerId = null;
      this.isEnded = false;
    }
  }

  onEnd(state: LobbyState): GameResult {
    state.lastWinners.clear();
    state.lastLosers.clear();
    let tiedIds: string[] = [];

    const connectedSelectedIds = state.selectedPlayers
      .toArray()
      .filter(id => state.players.has(id) && state.players.get(id)?.isConnected);

    const results: { id: string, size: number }[] = [];

    connectedSelectedIds.forEach(id => {
      const size = this.balloonSizes.get(id) || 0;
      results.push({ id, size });
    });

    let timeoutWinners: string[] = [];

    const is2v2 = state.currentGameType === "2v2" && connectedSelectedIds.length === 4;
    const ids = connectedSelectedIds;

    if (this.winnerId) {
      // Early burst win
      if (is2v2) {
        const isTeam1 = this.winnerId === ids[0] || this.winnerId === ids[1];
        const winners = isTeam1 ? [ids[0], ids[1]] : [ids[2], ids[3]];
        const losers = isTeam1 ? [ids[2], ids[3]] : [ids[0], ids[1]];

        winners.forEach(w => {
          state.lastWinners.push(w);
          timeoutWinners.push(w);
        });

        losers.forEach(l => {
          state.lastLosers.push(l);
        });
      } else {
        state.lastWinners.push(this.winnerId);

        results.forEach(l => {
          if (l.id !== this.winnerId) {
            state.lastLosers.push(l.id);
          }
        });
      }
    } else {
      // Timeout win logic (biggest sizes win)
      if (is2v2) {
        const getSize = (id: string) => results.find(r => r.id === id)?.size || 0;
        const t1Score = getSize(ids[0]) + getSize(ids[1]);
        const t2Score = getSize(ids[2]) + getSize(ids[3]);

        if (t1Score > 0 || t2Score > 0) {
          const winners = t1Score > t2Score ? [ids[0], ids[1]] : t2Score > t1Score ? [ids[2], ids[3]] : [...ids];
          const losers = t1Score > t2Score ? [ids[2], ids[3]] : t2Score > t1Score ? [ids[0], ids[1]] : [];
          if (t1Score === t2Score && t1Score > 0) tiedIds = [...winners];

          winners.forEach(w => {
            state.lastWinners.push(w);
            timeoutWinners.push(w);
          });

          losers.forEach(l => {
            state.lastLosers.push(l);
          });
        } else {
          // Nobody pumped
          ids.forEach(l => {
            state.lastLosers.push(l);
          });
        }
      } else {
        results.sort((a, b) => b.size - a.size);
        const max = results[0].size;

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
    }

    connectedSelectedIds.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        let prev = {};
        try { prev = JSON.parse(p.gameData); } catch (e) { }
        p.gameData = JSON.stringify({
          ...prev,
          finished: true,
          winnerId: this.winnerId,
          timeoutWinners: timeoutWinners
        });
      }
    });

    const leaderboard = results.map(r => {
      const p = state.players.get(r.id);
      const isWinner = state.lastWinners.includes(r.id);
      let scoreValue = r.size;
      let scoreLabel = r.size >= 100 ? "POPPED" : `${r.size}%`;

      if (is2v2) {
        const isTeam1 = r.id === ids[0] || r.id === ids[1];
        const getSize = (id: string) => results.find(res => res.id === id)?.size || 0;
        const teamScore = isTeam1 ? getSize(ids[0]) + getSize(ids[1]) : getSize(ids[2]) + getSize(ids[3]);
        scoreValue = teamScore;
        const indLabel = r.size >= 100 ? "POPPED" : `${r.size}%`;
        scoreLabel = teamScore >= 100 ? "POPPED" : `${teamScore}% Team Total (${indLabel} ind.)`;
      }

      return {
        playerId: r.id,
        playerName: p?.name || "Unknown",
        scoreValue,
        scoreLabel,
        isWinner
      };
    }).sort((a, b) => b.scoreValue - a.scoreValue);

    state.lastGameResult = JSON.stringify({
      type: "leaderboard",
      title: "Balloon Sizes",
      leaderboard
    });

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
