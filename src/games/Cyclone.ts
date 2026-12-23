import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { isFiniteInt, isFiniteNumber } from "../security/numbers";

const NUM_LIGHTS = 50;
const TARGET_INDEX = 0;

export class Cyclone implements IMiniGame {
  private stoppedPlayers: Map<string, number> = new Map();
  private numPlayers = 0;

  onInit(state: LobbyState): void {
    this.stoppedPlayers.clear();
    this.numPlayers = state.selectedPlayers.length;

    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0;
        p.gameData = JSON.stringify({ stoppedIndex: null });
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || typeof message !== "object") return;
    if (message.action !== "stop") return;
    if (!state.selectedPlayers.includes(client.sessionId)) return;
    if (this.stoppedPlayers.has(client.sessionId)) return;

    const index = readCycloneIndex(message);
    if (index === null) return;

    this.stoppedPlayers.set(client.sessionId, index);

    const p = state.players.get(client.sessionId);
    if (p) {
      p.gameData = JSON.stringify({ stoppedIndex: index });
    }

    // Check if all players have stopped
    if (this.stoppedPlayers.size === this.numPlayers) {
      state.timer = 1; // Instant transition to end
    }
  }

  onTick(state: LobbyState): void {
    // No specific tick logic needed
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.stoppedPlayers.delete(sessionId);
    this.numPlayers = state.selectedPlayers.length;
    if (this.numPlayers > 0 && this.stoppedPlayers.size >= this.numPlayers) {
      state.timer = 1;
    }
  }

  onEnd(state: LobbyState): GameResult {
    state.lastWinners.clear();
    state.lastLosers.clear();
    let tiedIds: string[] = [];

    const connectedSelectedIds = state.selectedPlayers
      .toArray()
      .filter(id => state.players.has(id) && state.players.get(id)?.isConnected);

    const distances: { id: string, distance: number, index: number }[] = [];

    connectedSelectedIds.forEach(id => {
      if (this.stoppedPlayers.has(id)) {
        const stoppedIdx = this.stoppedPlayers.get(id)!;
        // Circular distance formula
        let dist = Math.abs(stoppedIdx - TARGET_INDEX);
        dist = Math.min(dist, NUM_LIGHTS - dist);
        distances.push({ id, distance: dist, index: stoppedIdx });
      } else {
        // Did not lock in within the time limit
        distances.push({ id, distance: 999, index: -1 });
      }
    });

    distances.sort((a, b) => a.distance - b.distance);

    const is2v2 = state.currentGameType === "2v2" && connectedSelectedIds.length === 4;
    const ids = connectedSelectedIds;

    const getDist = (id: string) => distances.find(d => d.id === id)?.distance ?? 999;
    const t1Score = is2v2 ? getDist(ids[0]) + getDist(ids[1]) : 0;
    const t2Score = is2v2 ? getDist(ids[2]) + getDist(ids[3]) : 0;

    if (distances.length > 0) {
      if (is2v2) {
        let winners: string[] = [];
        let losers: string[] = [];
        
        if (t1Score < 1998 || t2Score < 1998) {
          if (t1Score <= t2Score) winners.push(ids[0], ids[1]);
          else losers.push(ids[0], ids[1]);
          
          if (t2Score <= t1Score) winners.push(ids[2], ids[3]);
          else losers.push(ids[2], ids[3]);
          if (t1Score === t2Score) tiedIds = [...winners];
        } else {
          losers.push(...ids);
        }

        winners.forEach(id => {
          state.lastWinners.push(id);
        });

        losers.forEach(id => {
          state.lastLosers.push(id);
        });
      } else {
        const bestDist = distances[0].distance;
        const winners = bestDist === 999 ? [] : distances.filter(d => d.distance === bestDist);
        const losers = bestDist === 999 ? distances : distances.filter(d => d.distance !== bestDist);
        if (winners.length > 1) tiedIds = winners.map(w => w.id);

        winners.forEach(w => {
          state.lastWinners.push(w.id);
        });

        losers.forEach(l => {
          state.lastLosers.push(l.id);
        });
      }
    }

    // Attach results locally so the UI can draw exactly who won and how close everyone was
    connectedSelectedIds.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        let prev = {};
        try { prev = JSON.parse(p.gameData); } catch (e) { }
        p.gameData = JSON.stringify({
          ...prev,
          finished: true,
          results: distances
        });
      }
    });

    const leaderboard = distances.map(d => {
      const p = state.players.get(d.id);
      let scoreLabel = d.distance === 999 ? "Timeout" : d.distance === 0 ? "BULLSEYE!" : `Missed by ${d.distance}`;
      let scoreValue = d.distance;

      if (is2v2) {
        const isTeam1 = d.id === ids[0] || d.id === ids[1];
        const teamScore = isTeam1 ? t1Score : t2Score;
        scoreValue = teamScore;
        const indLabel = d.distance === 999 ? "Timeout" : d.distance === 0 ? "BULLSEYE!" : `Missed by ${d.distance}`;
        
        if (teamScore >= 1998) {
          scoreLabel = `Team Timeout (${indLabel} ind.)`;
        } else if (teamScore === 0) {
          scoreLabel = `TEAM BULLSEYE! (${indLabel} ind.)`;
        } else {
          scoreLabel = `Missed by ${teamScore} total (${indLabel} ind.)`;
        }
      }

      return {
        playerId: d.id,
        playerName: p?.name || "Unknown",
        scoreValue: -scoreValue, // Lower distance is better, so negate it for sorting
        scoreLabel,
        isWinner: state.lastWinners.includes(d.id)
      };
    }).sort((a, b) => b.scoreValue - a.scoreValue);

    state.lastGameResult = JSON.stringify({
      type: "leaderboard",
      title: "Cyclone Precision",
      leaderboard
    });

    const actionScores: Record<string, number> = {};
    distances.forEach(d => {
      // A stop counts as action, including a bullseye. Timeout is no action.
      actionScores[d.id] = d.distance === 999 ? 0 : 1;
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
  }
}

function readCycloneIndex(message: { index?: unknown; angle?: unknown; timestamp?: unknown }): number | null {
  if (message.timestamp !== undefined) {
    if (!isFiniteNumber(message.timestamp) || message.timestamp < 0) return null;
  }
  const raw = message.index !== undefined ? message.index : message.angle;
  if (!isFiniteInt(raw) || raw < 0 || raw >= NUM_LIGHTS) return null;
  return raw;
}
