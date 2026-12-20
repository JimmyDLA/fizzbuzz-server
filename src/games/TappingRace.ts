import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { TapRateLimiter } from "../security/tapRate";

export class TappingRace implements IMiniGame {
  private tapRate = new TapRateLimiter();

  onInit(state: LobbyState): void {
    this.tapRate.reset();
    // Reset all selected players' transient gameScore
    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) p.gameScore = 0;
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || typeof message !== "object") return;
    if (message.action === "tap") {
      const p = state.players.get(client.sessionId);
      if (p && state.selectedPlayers.includes(client.sessionId)) {
        if (!this.tapRate.allow(client.sessionId)) return;
        let inc = 1;
        if (p.activeEffects) {
          try {
            const fx = JSON.parse(p.activeEffects);
            if (fx.turbo) inc = 1.5;
          } catch (e) {}
        }
        p.gameScore += inc;
      }
    }
  }

  onPlayerDisconnect(sessionId: string, _state: LobbyState): void {
    this.tapRate.forget(sessionId);
  }

  onTick(state: LobbyState): void {
    // No time-specific logic needed per tick for Tapping Race
  }

  onEnd(state: LobbyState): GameResult {
    let winners: string[] = [];
    const ids = state.selectedPlayers
      .toArray()
      .filter(id => state.players.has(id) && state.players.get(id)?.isConnected);

    let tiedIds: string[] = [];

    if (state.currentGameType === "2v2" && ids.length === 4) {
      const t1Score = (state.players.get(ids[0])?.gameScore || 0) + (state.players.get(ids[1])?.gameScore || 0);
      const t2Score = (state.players.get(ids[2])?.gameScore || 0) + (state.players.get(ids[3])?.gameScore || 0);

      if (t1Score >= t2Score && t1Score > 0) winners.push(ids[0], ids[1]);
      if (t2Score >= t1Score && t2Score > 0) winners.push(ids[2], ids[3]);
      if (t1Score === t2Score && t1Score > 0) tiedIds = [...winners];
    } else {
      let maxScore = 0;
      ids.forEach(id => {
        const p = state.players.get(id);
        if (p && p.gameScore > 0) {
          if (p.gameScore > maxScore) {
            maxScore = p.gameScore;
            winners = [id];
          } else if (p.gameScore === maxScore) {
            winners.push(id);
          }
        }
      });
      if (winners.length > 1) tiedIds = [...winners];
    }

    // Resolve universal variables
    state.lastWinners.clear();
    state.lastLosers.clear();

    winners.forEach(id => {
      state.lastWinners.push(id);
    });

    ids.forEach(id => {
      if (!winners.includes(id)) {
        state.lastLosers.push(id);
      }
    });

    const is2v2 = state.currentGameType === "2v2" && ids.length === 4;
    const t1Score = is2v2 ? (state.players.get(ids[0])?.gameScore || 0) + (state.players.get(ids[1])?.gameScore || 0) : 0;
    const t2Score = is2v2 ? (state.players.get(ids[2])?.gameScore || 0) + (state.players.get(ids[3])?.gameScore || 0) : 0;

    const leaderboard = ids.map(id => {
      const p = state.players.get(id);
      let scoreValue = p?.gameScore || 0;
      let scoreLabel = `${scoreValue} Taps`;

      if (is2v2) {
        const isTeam1 = id === ids[0] || id === ids[1];
        const teamScore = isTeam1 ? t1Score : t2Score;
        scoreValue = teamScore;
        scoreLabel = `${teamScore} Team Taps (${p?.gameScore || 0} Individually)`;
      }

      return {
        playerId: id,
        playerName: p?.name || "Unknown",
        scoreValue,
        scoreLabel,
        isWinner: winners.includes(id)
      };
    }).sort((a, b) => b.scoreValue - a.scoreValue);

    state.lastGameResult = JSON.stringify({
      type: "leaderboard",
      title: "Final Tap Counts",
      leaderboard
    });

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
}
