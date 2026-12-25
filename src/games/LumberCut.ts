import { Client } from "@colyseus/core";
import { emptyGameResult, GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { TapRateLimiter } from "../security/tapRate";
import {
  connectedSelectedIds,
  is2v2Round,
  memberScoresOf,
  write2v2Result,
} from "./team2v2";

export class LumberCut implements IMiniGame {
  private tapRate = new TapRateLimiter();

  onInit(state: LobbyState): void {
    this.tapRate.reset();
    const players = state.selectedPlayers.toArray();
    const type = state.currentGameType;

    const teams: any[] = [];
    if (type === "2v2" && players.length >= 4) {
      teams.push({ id: "Team 1", members: [players[0], players[1]], pairs: 0, next: 'left' });
      teams.push({ id: "Team 2", members: [players[2], players[3]], pairs: 0, next: 'left' });
    } else {
      // BR assigns everyone their own isolated solo 'team' container
      players.forEach((p, i) => {
        const playerEntity = state.players.get(p);
        teams.push({ id: playerEntity ? playerEntity.name : `Solo ${i+1}`, members: [p], pairs: 0, next: 'left' });
      });
    }

    const gameData = {
      teams,
      targetPairs: 20,
      gameOver: false,
      winners: [] as string[]
    };

    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0; 
        p.gameData = JSON.stringify(gameData);
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || typeof message !== "object") return;
    if (message.action === "pull") {
      const p = state.players.get(client.sessionId);
      if (!p || !state.selectedPlayers.includes(client.sessionId)) return;
      if (!this.tapRate.allow(client.sessionId)) return;

      const currentDataString = state.players.get(state.selectedPlayers[0])?.gameData || "{}";
      const gameData = JSON.parse(currentDataString);
      if (gameData.gameOver) return;

      const team = gameData.teams.find((t: any) => t.members.includes(client.sessionId));
      if (!team) return;

      // Validate button assignment constraints organically in team setups
      if (team.members.length > 1) {
        const isLeftPuller = team.members[0] === client.sessionId;
        if (isLeftPuller && message.side !== 'left') return; // Left puller strictly pulls left
        if (!isLeftPuller && message.side !== 'right') return; // Right puller strictly pulls right
      }

      if (team.next === message.side) {
        team.next = message.side === 'left' ? 'right' : 'left';
        if (message.side === 'right') { 
          // Reaching the right pull concludes a cohesive cross-cut sequence
          let inc = 1;
          if (p.activeEffects) {
            try {
              const fx = JSON.parse(p.activeEffects);
              if (fx.turbo) inc = 1.5;
            } catch (e) {}
          }
          team.pairs += inc;
        }

        if (team.pairs >= gameData.targetPairs) {
          gameData.gameOver = true;
          gameData.winners = team.members;
          state.timer = 2; // Victory animation delay hook
        }

        // Synchronize evaluated team movements
        state.selectedPlayers.forEach(id => {
          const player = state.players.get(id);
          if (player) player.gameData = JSON.stringify(gameData);
        });
      }
    }
  }

  onTick(state: LobbyState): void {}

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.tapRate.forget(sessionId);
    if (state.selectedPlayers.length === 0) return;
    const firstPlayer = state.players.get(state.selectedPlayers[0]);
    if (!firstPlayer) return;
    let gameData: any = {};
    try { gameData = JSON.parse(firstPlayer.gameData || "{}"); } catch(e) {}
    if (gameData.teams) {
      gameData.teams = gameData.teams.filter((t: any) => !t.members.includes(sessionId));
      state.selectedPlayers.forEach(id => {
        const player = state.players.get(id);
        if (player) player.gameData = JSON.stringify(gameData);
      });
    }
  }

  onEnd(state: LobbyState): GameResult {
    const ids = connectedSelectedIds(state);

    if (ids.length === 0) return emptyGameResult();

    let gameData: any = {};
    try {
      gameData = JSON.parse(state.players.get(ids[0])?.gameData || "{}");
    } catch(e) {}
    let winners: string[] = gameData.winners || [];
    let tiedIds: string[] = [];

    // Fallback: If timer expires without a full log severance, calculate the furthest pairing natively
    if (!gameData.gameOver || winners.length === 0) {
      let maxPairs = -1;
      let winningTeams: any[] = [];
      (gameData.teams || []).forEach((t: any) => {
        if (t.pairs > maxPairs) {
          maxPairs = t.pairs;
          winningTeams = [t];
        } else if (t.pairs === maxPairs) {
          winningTeams.push(t);
        }
      });
      
      winners = [];
      // Every team still at 0 pairs: nobody cut, so nobody wins.
      if (maxPairs > 0) {
        winningTeams.forEach(t => winners.push(...t.members));
        if (winningTeams.length > 1) tiedIds = [...winners];
      }
    }

    state.lastWinners.clear();
    state.lastLosers.clear();

    ids.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        if (winners.includes(id)) {
          state.lastWinners.push(id);
        } else {
          state.lastLosers.push(id);
        }
      }
    });

    const target = gameData.targetPairs || 20;
    const pairsOf = (id: string) => {
      const team = gameData.teams?.find((t: any) => t.members.includes(id));
      return team && typeof team.pairs === "number" ? team.pairs : 0;
    };
    const percentOf = (id: string) => {
      return Math.min(100, Math.round((pairsOf(id) / target) * 100));
    };

    if (is2v2Round(state, ids)) {
      const t1Score = percentOf(ids[0]);
      const t2Score = percentOf(ids[2]);
      write2v2Result(state, {
        type: "leaderboard",
        title: "Lumber Cut Results",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `${t1Score}% Cut`,
        team2ScoreLabel: `${t2Score}% Cut`,
        winners: state.lastWinners.toArray(),
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = pairsOf(id);
          return { scoreValue, scoreLabel: `${scoreValue} Logs` };
        }),
      });
    } else {
      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        const percent = percentOf(id);
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue: percent,
          scoreLabel: `${percent}% Cut`,
          isWinner: state.lastWinners.includes(id)
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Lumber Cut Results",
        leaderboard
      });
    }

    const actionScores: Record<string, number> = {};
    ids.forEach(id => {
      const team = (gameData.teams || []).find((t: any) => t.members.includes(id));
      actionScores[id] = team && typeof team.pairs === "number" ? team.pairs : 0;
    });

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
      actionScores,
    };
  }
}
