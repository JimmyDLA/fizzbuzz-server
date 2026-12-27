import { Client } from "@colyseus/core";
import { GameResult, IMiniGame } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";
import { scaleTestDelay } from "../online/onlineTiming";
import { isFiniteInt } from "../security/numbers";
import { TapRateLimiter } from "../security/tapRate";
import {
  connectedSelectedIds,
  decideHigherTeamScore,
  is2v2Round,
  memberScoresOf,
  write2v2Result,
  writeRoundOutcome,
} from "./team2v2";

/**
 * GO stays up after playback and before the input countdown.
 * Taps during GO count the same as taps during input. The countdown
 * still starts afterward at full length, so this beat is added to the
 * answer window instead of taken out of it.
 */
export const GO_PHASE_MS = 800;

/** Same lead-in the app plays before the first color. */
const PATTERN_LEAD_IN_MS = 1000;
const PATTERN_ON_MS = 500;
const PATTERN_OFF_MS = 250;

/**
 * While watch or go is on screen, the room clock still ticks once a second.
 * Hold it here so that tick cannot expire the match. The countdown is
 * `LobbyState.timer` only during `input`.
 */
const CLOCK_HOLD_SECONDS = 1;

/** Which SimonSays instance owns this room's round. Not synced to clients. */
const runIds = new WeakMap<LobbyState, string>();

/**
 * Milliseconds of pattern playback for this round.
 * Lead-in, then each color on for `500 * speedFactor` and off for `250 * speedFactor`.
 * `speedFactor = max(0.4, 1 - (round - 1) * 0.15)`. Rounded to the nearest millisecond.
 */
export function simonSaysPlaybackMs(sequenceLength: number, round: number): number {
  const speedFactor = Math.max(0.4, 1 - (round - 1) * 0.15);
  const stepMs = (PATTERN_ON_MS + PATTERN_OFF_MS) * speedFactor;
  return Math.round(PATTERN_LEAD_IN_MS + sequenceLength * stepMs);
}

/** Input window in whole seconds. Same formula as before the GO beat existed. */
export function simonSaysInputSeconds(sequenceLength: number): number {
  return Math.max(5, sequenceLength * 1 + 2);
}

function armTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(callback, scaleTestDelay(ms));
  detach(handle);
  return handle;
}

function armInterval(callback: () => void, ms: number): ReturnType<typeof setInterval> {
  const handle = setInterval(callback, scaleTestDelay(ms));
  detach(handle);
  return handle;
}

function detach(handle: { unref?: () => void } | null | undefined): void {
  if (handle && typeof handle.unref === "function") handle.unref();
}

/**
 * Phases synced on every selected player's `gameData.phase`:
 * `watch` while the pattern plays, `go` for `GO_PHASE_MS`, then `input`.
 * Taps count during `go` and `input`. Taps during `watch` are ignored.
 * A tap that would end the round during `go` is remembered and applied
 * when `input` starts, so the phase timer is not cancelled early.
 * `LobbyState.timer` counts the input window down, one second at a time,
 * starting at `simonSaysInputSeconds`. Watch ends on a millisecond timer
 * at `simonSaysPlaybackMs`, not on the room's 1s tick.
 */
export class SimonSays implements IMiniGame {
  private runId = "";
  private stopped = false;
  private phaseToken = 0;
  private inputGeneration = 0;
  /**
   * A tap during `go` already finished the pattern or eliminated everyone.
   * `enterInput` applies that result. Resolving inside `go` would clear
   * the phase timer and skip the rest of the answer window.
   */
  private resolveOnInput = false;
  private phaseTimer: ReturnType<typeof setTimeout> | null = null;
  private inputInterval: ReturnType<typeof setInterval> | null = null;
  private inputEndTimer: ReturnType<typeof setTimeout> | null = null;
  /** Seconds the input clock is showing. Lobby ticks must not change this. */
  private displayedTimer = CLOCK_HOLD_SECONDS;
  /** Last JSON written to selected players. A rejoin copies this. */
  private latestJson = "";
  /** Full round state, including the sequence. Never written to clients during input. */
  private liveData: any = null;
  private tapRate = new TapRateLimiter();

  onInit(state: LobbyState): void {
    this.stopped = false;
    this.resolveOnInput = false;
    this.runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    runIds.set(state, this.runId);
    this.stopTimers();
    this.tapRate.reset();
    this.liveData = null;

    const activePlayers = state.selectedPlayers.toArray();
    const sequence = [Math.floor(Math.random() * 4)];
    const gameData = {
      phase: "watch",
      sequence,
      currentRound: 1,
      activePlayers,
      roundStartActivePlayers: [...activePlayers],
      failedPlayers: [] as string[],
      progress: {} as Record<string, number>,
      isGameOver: false,
      winners: [] as string[]
    };

    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) p.gameScore = 0;
    });

    this.enterWatch(state, gameData);
  }

  onMessage(client: Client, message: any, state: LobbyState): void {
    if (!message || typeof message !== "object") return;
    if (message.action === "tap") {
      const id = client.sessionId;
      if (!isFiniteInt(message.color)) return;
      if (!this.tapRate.allow(id)) return;

      const gameData = this.read(state);
      if (!gameData) return;

      if (gameData.isGameOver) return;
      if (gameData.phase !== "go" && gameData.phase !== "input") return;
      if (!gameData.activePlayers.includes(id)) return;

      const progress = gameData.progress[id] || 0;

      // If the player has already completed the sequence for this round, ignore extra taps.
      if (progress >= gameData.sequence.length) return;

      const expected = gameData.sequence[progress];

      // Ending the round here would clear the GO timer. Keep the tap and
      // resolve it when input starts, so GO still elapses first.
      const holdForInput = (): boolean => {
        if (gameData.phase !== "go") return false;
        this.resolveOnInput = true;
        this.syncGameData(state, gameData);
        return true;
      };

      if (message.color === expected) {
        gameData.progress[id] = progress + 1;

        if (gameData.progress[id] === gameData.sequence.length) {
          const p = state.players.get(id);
          if (p) p.gameScore = gameData.currentRound;
        }

        let allFinished = true;
        gameData.activePlayers.forEach((pId: string) => {
          if ((gameData.progress[pId] || 0) < gameData.sequence.length) {
            allFinished = false;
          }
        });

        if (allFinished) {
          if (holdForInput()) return;
          const isMultiplayer = state.selectedPlayers.length > 1;
          if (isMultiplayer && gameData.activePlayers.length === 1) {
            // The last remaining player completed the round successfully!
            gameData.isGameOver = true;
            gameData.winners = [gameData.activePlayers[0]];
            this.syncGameData(state, gameData);
            this.releaseToRoomClock(state);
          } else {
            this.syncGameData(state, gameData);
            this.finishInput(state);
          }
          return;
        }
      } else {
        // Wrong color -> elimination
        gameData.failedPlayers.push(id);
        gameData.activePlayers = gameData.activePlayers.filter((pId: string) => pId !== id);

        const isMultiplayer = state.selectedPlayers.length > 1;
        if (gameData.activePlayers.length === 0) {
          if (holdForInput()) return;
          gameData.isGameOver = true;
          // Tie between all players who started the current round active, unless it's round 1 (nobody completed round 1)
          if (gameData.currentRound === 1) {
            gameData.winners = [];
          } else {
            gameData.winners = isMultiplayer ? (gameData.roundStartActivePlayers || []) : [];
          }
          this.syncGameData(state, gameData);
          this.releaseToRoomClock(state);
          return;
        }
        // Note: we do NOT end the game if gameData.activePlayers.length === 1.
        // We let that last player continue inputting to see if they get it right.
      }

      this.syncGameData(state, gameData);
    }
  }

  onTick(state: LobbyState): void {
    if (this.stopped) return;
    if (runIds.get(state) !== this.runId) return;
    if (state.phase !== "playing") return;
    if (state.currentCategory !== "Simon Says") return;

    const gameData = this.read(state);
    if (!gameData) return;
    if (gameData.isGameOver) {
      // The room already subtracted a second. Leave that value so the match can end.
      this.stopped = true;
      this.stopTimers();
      return;
    }

    state.timer = this.displayedTimer;
  }

  onPlayerReconnect(sessionId: string, state: LobbyState): void {
    if (runIds.get(state) !== this.runId) return;
    if (!this.latestJson) return;
    const player = state.players.get(sessionId);
    if (player) player.gameData = this.latestJson;
    const payload = this.latestJson;
    state.selectedPlayers.forEach(id => {
      const seat = state.players.get(id);
      if (seat) seat.gameData = payload;
    });
  }

  onPlayerDisconnect(sessionId: string, state: LobbyState): void {
    this.tapRate.forget(sessionId);
    if (state.selectedPlayers.length === 0) return;
    const gameData = this.read(state);
    if (!gameData) return;
    gameData.activePlayers = (gameData.activePlayers || []).filter((pId: string) => pId !== sessionId);
    gameData.failedPlayers = (gameData.failedPlayers || []).filter((pId: string) => pId !== sessionId);
    if (gameData.progress) delete gameData.progress[sessionId];
    let ended = false;
    if (gameData.activePlayers.length <= 1 && !gameData.isGameOver) {
      if (gameData.activePlayers.length === 1) {
        const survivorId = gameData.activePlayers[0];
        gameData.isGameOver = true;
        gameData.winners = [survivorId];
        // A normal elimination records the survivor's round before the game
        // ends, so they rank strictly above someone knocked out at 0. The
        // disconnect path has to do the same, or a 0-round knockout ties the
        // winner on the betting board and skips the drink.
        const survivor = state.players.get(survivorId);
        const round = typeof gameData.currentRound === "number" && gameData.currentRound > 0
          ? gameData.currentRound
          : 1;
        if (survivor && (survivor.gameScore || 0) < round) survivor.gameScore = round;
        ended = true;
      }
    }
    this.syncGameData(state, gameData);
    if (ended) this.releaseToRoomClock(state);
  }

  onEnd(state: LobbyState): GameResult {
    this.stopped = true;
    this.stopTimers();

    let gameData: any = this.read(state) ?? {};
    if (!gameData.winners && !gameData.activePlayers) {
      const firstPlayerId = state.selectedPlayers[0];
      const firstPlayer = state.players.get(firstPlayerId);
      if (firstPlayer) {
        try { gameData = JSON.parse(firstPlayer.gameData); } catch (e) {}
      }
    }

    const ids = connectedSelectedIds(state);
    const is2v2 = is2v2Round(state, ids);
    const scoreOf = (id: string) => state.players.get(id)?.gameScore || 0;

    let winners: string[] = [];
    let tiedIds: string[] = [];

    if (is2v2) {
      const t1Score = scoreOf(ids[0]) + scoreOf(ids[1]);
      const t2Score = scoreOf(ids[2]) + scoreOf(ids[3]);
      const decided = decideHigherTeamScore(ids, t1Score, t2Score);
      winners = decided.winners;
      tiedIds = decided.tiedIds;
      writeRoundOutcome(state, ids, winners);
      write2v2Result(state, {
        type: "leaderboard",
        title: "Simon Says Results",
        state,
        ids,
        team1Score: t1Score,
        team2Score: t2Score,
        team1ScoreLabel: `Survived ${t1Score} Rounds`,
        team2ScoreLabel: `Survived ${t2Score} Rounds`,
        winners,
        memberScores: memberScoresOf(ids, (id) => {
          const scoreValue = scoreOf(id);
          return { scoreValue, scoreLabel: `${scoreValue} Rounds` };
        }),
      });
    } else {
      winners = gameData.winners || [];

      // Room timer expired before winners were set. Players still in who have
      // survived a round share the win. Round 0 (nobody has survived a round)
      // drinks everyone. Simon Says does not report actionScores: elimination
      // and outlasting decide the result, including when every gameScore is 0.
      if (winners.length === 0 && gameData.activePlayers && gameData.activePlayers.length > 0) {
        const active: string[] = gameData.activePlayers;
        const survivedARound = active.some((id: string) => (state.players.get(id)?.gameScore || 0) > 0);
        if (survivedARound) winners = [...active];
      }

      tiedIds = winners.length > 1 ? [...winners] : [];
      writeRoundOutcome(state, ids, winners);

      const leaderboard = ids.map(id => {
        const p = state.players.get(id);
        const isWinner = winners.includes(id);
        const rounds = p?.gameScore || 0;
        return {
          playerId: id,
          playerName: p?.name || "Unknown",
          scoreValue: rounds,
          scoreLabel: `Survived ${rounds} Rounds`,
          isWinner
        };
      }).sort((a, b) => b.scoreValue - a.scoreValue);

      state.lastGameResult = JSON.stringify({
        type: "leaderboard",
        title: "Simon Says Results",
        leaderboard
      });
    }

    return {
      winners: state.lastWinners.toArray(),
      losers: state.lastLosers.toArray(),
      tiedIds,
    };
  }

  private enterWatch(state: LobbyState, gameData: any): void {
    gameData.phase = "watch";
    this.displayedTimer = CLOCK_HOLD_SECONDS;
    state.timer = CLOCK_HOLD_SECONDS;
    this.syncGameData(state, gameData);
    const ms = simonSaysPlaybackMs(gameData.sequence.length, gameData.currentRound);
    this.armPhase(ms, () => this.enterGo(state));
  }

  private enterGo(state: LobbyState): void {
    const gameData = this.live(state, "watch");
    if (!gameData) return;
    gameData.phase = "go";
    // The answer window opens here. Drop the previous round's progress so
    // a tap during GO starts this sequence at zero.
    gameData.progress = {};
    gameData.activePlayers.forEach((id: string) => {
      gameData.progress[id] = 0;
    });
    this.displayedTimer = CLOCK_HOLD_SECONDS;
    state.timer = CLOCK_HOLD_SECONDS;
    this.syncGameData(state, gameData);
    this.armPhase(GO_PHASE_MS, () => this.enterInput(state));
  }

  private enterInput(state: LobbyState): void {
    const gameData = this.live(state, "go");
    if (!gameData) return;
    const resolve = this.resolveOnInput;
    this.resolveOnInput = false;
    gameData.phase = "input";
    // Taps during GO already moved these numbers. Filling only the gaps
    // keeps that progress and still shows 0 for anyone who has not tapped.
    gameData.activePlayers.forEach((id: string) => {
      if (typeof gameData.progress[id] !== "number") gameData.progress[id] = 0;
    });
    if (resolve) {
      this.syncGameData(state, gameData);
      this.finishInput(state);
      return;
    }
    const seconds = simonSaysInputSeconds(gameData.sequence.length);
    this.displayedTimer = seconds;
    state.timer = seconds;
    this.syncGameData(state, gameData);
    this.startInputClock(state, seconds);
  }

  private finishInput(state: LobbyState): void {
    this.clearInputClock();
    const gameData = this.live(state, "input");
    if (!gameData) return;

    const seqLen = gameData.sequence.length;
    const newlyFailed: string[] = [];

    gameData.activePlayers.forEach((id: string) => {
      if ((gameData.progress[id] || 0) < seqLen) {
        newlyFailed.push(id);
      }
    });

    newlyFailed.forEach(id => {
      gameData.failedPlayers.push(id);
      gameData.activePlayers = gameData.activePlayers.filter((pId: string) => pId !== id);
    });

    gameData.activePlayers.forEach((id: string) => {
      const p = state.players.get(id);
      if (p) p.gameScore = gameData.currentRound;
    });

    const isMultiplayer = state.selectedPlayers.length > 1;
    if (gameData.activePlayers.length === 0) {
      gameData.isGameOver = true;
      if (gameData.currentRound === 1) {
        gameData.winners = [];
      } else {
        gameData.winners = isMultiplayer ? (gameData.roundStartActivePlayers || []) : [];
      }
      this.syncGameData(state, gameData);
      this.releaseToRoomClock(state);
      return;
    }

    if (isMultiplayer && gameData.activePlayers.length === 1) {
      // Since the last active player completed the sequence, they win.
      gameData.isGameOver = true;
      gameData.winners = [gameData.activePlayers[0]];
      this.syncGameData(state, gameData);
      this.releaseToRoomClock(state);
      return;
    }

    gameData.currentRound++;
    gameData.sequence.push(Math.floor(Math.random() * 4));
    gameData.roundStartActivePlayers = [...gameData.activePlayers];
    this.enterWatch(state, gameData);
  }

  private startInputClock(state: LobbyState, seconds: number): void {
    this.clearInputClock();
    const generation = this.inputGeneration;
    this.inputInterval = armInterval(() => {
      if (generation !== this.inputGeneration || this.stopped) return;
      if (!this.live(state, "input")) return;
      const next = this.displayedTimer - 1;
      if (next <= 0) return;
      this.displayedTimer = next;
      state.timer = next;
    }, 1000);
    this.inputEndTimer = armTimeout(() => {
      if (generation !== this.inputGeneration || this.stopped) return;
      this.finishInput(state);
    }, seconds * 1000);
  }

  private armPhase(ms: number, next: () => void): void {
    this.clearPhaseTimer();
    const token = this.phaseToken;
    this.phaseTimer = armTimeout(() => {
      if (token !== this.phaseToken || this.stopped) return;
      next();
    }, ms);
  }

  private releaseToRoomClock(state: LobbyState): void {
    this.stopped = true;
    this.stopTimers();
    state.timer = 0;
  }

  private stopTimers(): void {
    this.clearPhaseTimer();
    this.clearInputClock();
  }

  private clearPhaseTimer(): void {
    this.phaseToken += 1;
    if (this.phaseTimer) {
      clearTimeout(this.phaseTimer);
      this.phaseTimer = null;
    }
  }

  private clearInputClock(): void {
    this.inputGeneration += 1;
    if (this.inputInterval) {
      clearInterval(this.inputInterval);
      this.inputInterval = null;
    }
    if (this.inputEndTimer) {
      clearTimeout(this.inputEndTimer);
      this.inputEndTimer = null;
    }
  }

  private live(state: LobbyState, expectedPhase: string): any | null {
    if (this.stopped) return null;
    if (runIds.get(state) !== this.runId) return null;
    if (state.phase !== "playing") return null;
    if (state.currentCategory !== "Simon Says") return null;
    const gameData = this.read(state);
    if (!gameData || gameData.isGameOver) return null;
    if (gameData.phase !== expectedPhase) return null;
    return gameData;
  }

  private read(state: LobbyState): any | null {
    if (this.liveData && runIds.get(state) === this.runId) return this.liveData;
    const id = state.selectedPlayers[0];
    if (!id) return null;
    const holder = state.players.get(id);
    if (!holder) return null;
    try {
      return JSON.parse(holder.gameData);
    } catch (e) {
      return null;
    }
  }

  private syncGameData(state: LobbyState, gameData: any) {
    this.liveData = gameData;
    const publicData = publicSimonSaysState(gameData);
    const dataStr = JSON.stringify(publicData);
    this.latestJson = dataStr;
    state.selectedPlayers.forEach(id => {
      const p = state.players.get(id);
      if (p) p.gameData = dataStr;
    });
  }
}

/**
 * The client needs the colors while they play back. During input the player
 * is answering from memory, so the sequence stays on the server.
 * `@view()` cannot hide fields inside the synced `gameData` JSON string.
 */
export function publicSimonSaysState(gameData: any): any {
  const sequence = Array.isArray(gameData?.sequence) ? gameData.sequence : [];
  const revealSequence = gameData?.phase === "watch" || gameData?.phase === "go" || gameData?.isGameOver === true;
  return {
    ...gameData,
    sequence: revealSequence ? sequence : undefined,
    sequenceLength: sequence.length,
  };
}
