import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { TapRateLimiter } from "../security/tapRate";
import {
  connectedSelectedIds,
  decideHigherTeamScore,
  is2v2Round,
  memberScoresOf,
  write2v2Result,
  writeRoundOutcome,
} from "./team2v2";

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
    const ids = connectedSelectedIds(state);

    let tiedIds: string[] = [];
    const scoreOf = (id: string) => state.players.get(id)?.gameScore || 0;
    const is2v2 = is2v2Round(state, ids);
    const t1Score = is2v2 ? scoreOf(ids[0]) + scoreOf(ids[1]) : 0;
    const t2Score = is2v2 ? scoreOf(ids[2]) + scoreOf(ids[3]) : 0;

    if (is2v2) {
      const decided = decideHigherTeamScore(ids, t1Score, t2Score);
      winners = decided.winners;
      tiedIds = decided.tiedIds;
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

    writeRoundOutcome(state, ids, winners);

    if (is2v2) {
      write2v2Result(state, {
        type: "leaderboard",
        title: "Final Tap Counts",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `${t1Score} Team Taps`,
        team2ScoreLabel: `${t2Score} Team Taps`,
        winners,
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = scoreOf(id);
          return { scoreValue, scoreLabel: `${scoreValue} Taps` };
        }),
      });
    } else {
      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        const scoreValue = p?.gameScore || 0;
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue,
          scoreLabel: `${scoreValue} Taps`,
          isWinner: winners.includes(id)
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Final Tap Counts",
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
}
