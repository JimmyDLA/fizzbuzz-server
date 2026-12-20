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

interface PaintProgress {
  coverage: number;
  updatedAt: number;
}

export class ScreenPainting implements IMiniGame {
  private winnerId: string | null = null;
  private startedAt = 0;
  private progress = new Map<string, PaintProgress>();

  onInit(state: LobbyState): void {
    this.winnerId = null;
    this.startedAt = Date.now();
    this.progress.clear();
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

    if (message.action === "progress") {
      const p = state.players.get(client.sessionId);
      if (!p || this.winnerId) return;
      const coverage = this.acceptCoverage(client.sessionId, message.coverage);
      if (coverage === null) return;
      p.gameScore = coverage;
    }

    if (message.action === "finished" && !this.winnerId) {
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
    if (this.winnerId === sessionId) {
      this.winnerId = null;
    }
  }

  onEnd(state: LobbyState): GameResult {
    state.lastWinners.clear();
    state.lastLosers.clear();

    const connectedSelectedIds = state.selectedPlayers
      .toArray()
      .filter(id => state.players.has(id) && state.players.get(id)?.isConnected);

    let tiedIds: string[] = [];

    if (this.winnerId) {
      state.lastWinners.push(this.winnerId);

      connectedSelectedIds.forEach(id => {
        if (id !== this.winnerId) {
          state.lastLosers.push(id);
        }
      });
    } else {
      // Timeout - find player with highest coverage.
      // A tie keeps the first id in selectedPlayers (strict >), not every tied player.
      let highestCoverage = -1;
      let topPlayerId: string | null = null;
      connectedSelectedIds.forEach(id => {
        const p = state.players.get(id);
        const score = p?.gameScore || 0;
        if (score > highestCoverage) {
          highestCoverage = score;
          topPlayerId = id;
        }
      });

      if (highestCoverage > 0) {
        const tied = connectedSelectedIds.filter(id => (state.players.get(id)?.gameScore || 0) === highestCoverage);
        if (tied.length > 1) tiedIds = tied;
      }

      if (topPlayerId && highestCoverage > 0) {
        this.winnerId = topPlayerId;
        state.lastWinners.push(topPlayerId);

        connectedSelectedIds.forEach(id => {
          if (id !== topPlayerId) {
            state.lastLosers.push(id);
          }
        });
      } else {
        // Everyone loses
        connectedSelectedIds.forEach(id => {
          state.lastLosers.push(id);
        });
      }
    }

    // Set leaderboard data for the resolution / results screen
    const leaderboard = connectedSelectedIds.map(id => {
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

    const actionScores: Record<string, number> = {};
    connectedSelectedIds.forEach(id => {
      actionScores[id] = state.players.get(id)?.gameScore || 0;
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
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
