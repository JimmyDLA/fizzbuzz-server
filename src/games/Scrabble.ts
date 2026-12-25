import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import englishWords from 'an-array-of-english-words';
import {
  connectedSelectedIds,
  decideHigherTeamScore,
  is2v2Round,
  memberScoresOf,
  write2v2Result,
  writeRoundOutcome,
} from "./team2v2";

// Initialize Dictionary in memory once for instant local validation
const DICTIONARY = new Set(englishWords.map(w => w.toUpperCase()));
const FIVE_LETTER_WORDS = englishWords.filter(w => w.length === 5).map(w => w.toUpperCase());

export class Scrabble implements IMiniGame {
  onInit(state: LobbyState): void {
    const activePlayers = state.selectedPlayers.toArray();
    
    // Pick a guaranteed valid 5-letter word
    const baseWord = FIVE_LETTER_WORDS[Math.floor(Math.random() * FIVE_LETTER_WORDS.length)];
    // Scramble the letters
    const letters = baseWord.split('').sort(() => Math.random() - 0.5);

    const gameData = {
      letters, // e.g. ["A", "P", "P", "L", "E"]
      foundWords: {} as Record<string, string[]>, // playerId -> ["PAL", "LAP", "APPLE"]
    };

    activePlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) {
        p.gameScore = 0; // Initialize score
        gameData.foundWords[id] = [];
        p.gameData = JSON.stringify(gameData);
      }
    });
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (message.action === "submit_word") {
      const id = client.sessionId;
      const word = (message.word || "").toUpperCase();

      const firstPlayer = state.players.get(state.selectedPlayers[0]);
      if (!firstPlayer) return;

      let gameData: any;
      try { gameData = JSON.parse(firstPlayer.gameData); } catch (e) { return; }

      // Validate the word
      let isValid = false;
      let isDuplicate = false;
      
      const playerFoundWords = gameData.foundWords[id] || [];

      // Ensure length is >= 2
      if (word.length >= 2) {
        // Ensure the word hasn't been submitted yet
        if (playerFoundWords.includes(word)) {
          isDuplicate = true;
        } else {
          // Ensure it can actually be formed by the given letters
          if (this.canFormWord(word, gameData.letters)) {
            // Check dictionary
            if (DICTIONARY.has(word)) {
              isValid = true;
            }
          }
        }
      }

      if (isValid) {
        playerFoundWords.push(word);
        gameData.foundWords[id] = playerFoundWords;

        // Add points based on length
        const p = state.players.get(id);
        if (p) {
          let pts = word.length;
          if (p.activeEffects) {
            try {
              const fx = JSON.parse(p.activeEffects);
              if (fx.turbo) pts = Math.round(pts * 1.5);
            } catch (e) {}
          }
          p.gameScore += pts;
        }

        this.syncGameData(state, gameData);
      }

      // Send immediate UI feedback
      client.send("word_feedback", { word, isValid, isDuplicate });
    }
  }

  onTick(state: LobbyState): void {
    // Standard 30 second timer handled by the room. No custom ticking needed.
  }

  onEnd(state: LobbyState): GameResult {
    const ids = connectedSelectedIds(state);
    const is2v2 = is2v2Round(state, ids);

    const getScore = (id: string) => state.players.get(id)?.gameScore || 0;
    
    let winners: string[] = [];
    let tiedIds: string[] = [];
    const t1Score = is2v2 ? getScore(ids[0]) + getScore(ids[1]) : 0;
    const t2Score = is2v2 ? getScore(ids[2]) + getScore(ids[3]) : 0;
    
    if (is2v2) {
      const decided = decideHigherTeamScore(ids, t1Score, t2Score);
      winners = decided.winners;
      tiedIds = decided.tiedIds;
    } else {
      let maxScore = -1;
      ids.forEach(id => {
        const score = getScore(id);
        if (score > maxScore) maxScore = score;
      });

      ids.forEach(id => {
        const score = getScore(id);
        if (score === maxScore && maxScore > 0) {
          winners.push(id);
        }
      });
      if (winners.length > 1) tiedIds = [...winners];
    }

    writeRoundOutcome(state, ids, winners);

    if (is2v2) {
      write2v2Result(state, {
        type: "leaderboard",
        title: "Scrabble Results",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `${t1Score} Team Points`,
        team2ScoreLabel: `${t2Score} Team Points`,
        winners,
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = getScore(id);
          return { scoreValue, scoreLabel: `${scoreValue} pts` };
        }),
      });
    } else {
      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue: p?.gameScore || 0,
          scoreLabel: `${p?.gameScore || 0} Points`,
          isWinner: winners.includes(id)
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Scrabble Results",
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

  private canFormWord(word: string, availableLetters: string[]): boolean {
    const counts: Record<string, number> = {};
    for (const char of availableLetters) {
      counts[char] = (counts[char] || 0) + 1;
    }
    
    for (const char of word) {
      if (!counts[char] || counts[char] === 0) return false;
      counts[char]--;
    }
    return true;
  }

  private syncGameData(state: LobbyState, gameData: any) {
    const dataStr = JSON.stringify(gameData);
    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) p.gameData = dataStr;
    });
  }
}
