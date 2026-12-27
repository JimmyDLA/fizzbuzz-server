import { Room, Client, CloseCode, ServerError } from "@colyseus/core";
import { DrinkChain, LobbyState, Player, PodiumEntry, StandingEntry } from "./schema/LobbyState";
import { GameResult, IMiniGame } from "../games/IMiniGame";
import { TappingRace } from "../games/TappingRace";
import { MathProblem } from "../games/MathProblem";
import { HotPotato } from "../games/HotPotato";
import { LumberCut } from "../games/LumberCut";
import { Trivia } from "../games/Trivia";
import { Cyclone } from "../games/Cyclone";
import { BalloonInflate } from "../games/BalloonInflate";
import { SimonSays } from "../games/SimonSays";
import { Scrabble } from "../games/Scrabble";
import { ScreenPainting } from "../games/ScreenPainting";
import { Perfection } from "../games/Perfection";
import { StakeYourClaim } from "../games/StakeYourClaim";
import { applyDoublePoints, applyNoActionRound, scoreGameResult } from "./scoring";
import { apply2v2WinnerSafetyNet } from "../games/team2v2";
import {
  BETTING_PAYOUT_EVENT,
  BETTING_ROUND_EVENT,
  BettingPayoutPayload,
  BettingPayoutReason,
  BettingPayoutView,
  BettingRoundPayload,
  BettingWagerView,
  bettingPayoutWithDoublePoints,
  isBettingRound,
  isNoActionResult,
  Placement,
  splitPot,
  standingsForPlayers,
  wagerForPoints,
} from "./betting";
import { claimRoomCodeNow, releaseRoomCode } from "./roomCodes";
import { MAX_ROOM_PLAYERS, MIN_CONNECTED_PLAYERS, connectedPlayerIds, hasEnoughConnectedPlayers } from "./connectedPlayers";
import { LOBBY_ERROR_EVENT, invalidRoundsError, notEnoughPlayersError, notHostError, roundsLockedError } from "./lobbyErrors";
import {
  GAME_OVER_EVENT,
  GameOverPayload,
  RETURN_TO_LOBBY_MESSAGE,
  RankedPlayer,
  SET_ROUNDS_MESSAGE,
  buildPodium,
  buildStandings,
  isRoundChoice,
  upcomingRoundNumber,
} from "./matchLength";
import { specialtyCardDropPool, specialtyCardRarity } from "./specialtyCards";
import type { OnlineJoinAuth } from "../online/onlineAuth";
import {
  countdownPhaseSeconds,
  defaultPlayingTimerSeconds,
  gameTickMs,
  playingTimerSecondsForCategory,
  postGameWaitMs,
} from "../online/onlineTiming";
import { throttleJoinFromAuth } from "../security/joinThrottle";
import {
  ConnectionMessageRateLimiter,
  wrapOnMessageWithRateLimit,
} from "../security/messageRateLimit";
import { redactSensitiveForLog } from "../security/redactSensitive";

export const GAME_TYPES = ["2v2", "BR"] as const;
export const CATEGORIES = ["Tapping Race", "Math Problem", "Hot Potato", "Lumber Cut", "Trivia", "Cyclone", "Balloon Inflate", "Simon Says", "Scrabble", "Screen Painting", "Perfection", "Stake Your Claim"];
const EXCLUDED_TURBO_GAMES = ["Hot Potato", "Simon Says"];
/** Mini-games that stay Battle Royale when the wheel or a client asks for 2v2. */
export const NON_2V2_CATEGORIES = ["Hot Potato"];

/**
 * Dev-only host tools (`dev_start_wheel`, `dev_award_card`, `dev_force_betting`).
 * Enabled only when ALLOW_DEV_TOOLS=1 and NODE_ENV is "development" or "test".
 * Off by default, including production.
 */
export const DEV_TOOLS_ENV = "ALLOW_DEV_TOOLS";

export function isDevToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const devOrTest = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  return devOrTest && env[DEV_TOOLS_ENV] === "1";
}

/** How long an abnormal disconnect keeps its roster seat. */
export const RECONNECT_GRACE_SECONDS = 120;

/**
 * Next pass for one chain. The round has no global running total.
 * An untouched chain sends the drinks it currently holds.
 * After that chain has been deflected, the next pass is those drinks plus 1. No cap.
 * Another chain does not change this number. Totals add only when both chains sit on the same holder.
 */
export function shieldDrinksToPass(drinks: number, deflections: number): number {
  return deflections <= 0 ? drinks : drinks + 1;
}

/**
 * How long resolution keeps waiting on a Shield target who is disconnected but still seated.
 * This is the decision window, not the 120s reconnect grace. Jimmy can overrule the length (CRD-017).
 */
export const SHIELD_DECISION_MS = 15_000;

export interface ShieldPassResult {
  /** Merged amount this deflection passed. Same value as CardUsedEvent.drinksToPass. */
  drinksToPass: number;
  holderId: string;
  deflections: number;
}

/** A hand may hold two cards. One extra card is temporary so the player can choose what to drop. */
export const HAND_CAP = 2;
/** Window before the server discards the card the player has held the longest. */
export const PENDING_DISCARD_MS = 15_000;

export class LobbyRoom extends Room {
  state!: LobbyState;
  maxClients = MAX_ROOM_PLAYERS;
  gameLoopInterval: any;
  activeGame: IMiniGame | null = null;
  private disconnectedPlayersCache = new Map<string, { score: number, drinks: number, cards: string[], cardAcquiredAt: number[], cardEarnedRounds?: number[], activeEffects: string, userId?: string }>();
  /** Parallel to `player.cards`: lower means held longer. Keyed by session id. */
  private cardAcquiredAt = new Map<string, number[]>();
  private nextAcquiredAt = 1;
  private pendingDiscardTimers = new Map<string, { clear(): void }>();
  private isCardLocked: boolean = false;
  /** Set once the podium is in room state and the room is closing. */
  private matchOver: boolean = false;
  /**
   * True while the lobby→chart patch is being sent.
   * Ready flags are still true in that patch. A clock tick inside
   * broadcastPatch must not treat them as a fresh chart ready check.
   */
  private lobbyStartPatch = false;
  /** Session ids inside the reconnect grace window. They hold a seat until they return or the window ends. */
  private graceSessionIds = new Set<string>();
  /** Original join order. A grace reconnect keeps the same number, so host selection stays stable. */
  private nextJoinOrder = 0;
  private joinOrder = new Map<string, number>();
  /** Stakes have been removed from score for the current betting round. */
  private bettingLocked = false;
  /**
   * 1-based rounds queued by `dev_force_betting`.
   * Removed when that round's resolution finishes. An abort keeps the entry,
   * because the same round is replayed. Natural multiples of 5 are not stored.
   */
  private forcedBettingRounds = new Set<number>();
  /** The pot has been paid or refunded by a game result. Abort will not return it again. */
  private bettingSettled = false;
  /** Players who staked this betting round, in selected order. */
  private bettingPlayerIds: string[] = [];
  /** Stake locked for each player id, including a seat that is later removed. */
  private bettingStakes = new Map<string, number>();
  /** Deadlines for disconnected seated Shield targets. Cleared when they act, the window ends, or the seat is removed. */
  private shieldHold = new Map<string, { deadline: number; acted: boolean }>();
  private shieldHoldTimer: ReturnType<typeof setTimeout> | null = null;
  /** Code held until the room is disposed, including the gap before the matchmaker lists it. */
  private claimedRoomCode: string | null = null;
  /** Per-connection token bucket. Created in onCreate before handlers register. */
  private messageRateLimiter = new ConnectionMessageRateLimiter();
  /**
   * Mini-games that have actually started this match. A wheel spin, Respin, or
   * Wild Card does not add here; the category is recorded when countdown or
   * play begins so a skipped game stays in the pool.
   */
  private playedCategories = new Set<string>();
  /** Last mini-game that started this match. Used so a refill cannot repeat it immediately. */
  private lastPlayedCategory: string | null = null;

  /** Test hook so a suite can install a tighter bucket without touching process env. */
  replaceMessageRateLimiterForTests(limiter: ConnectionMessageRateLimiter): void {
    this.messageRateLimiter = limiter;
  }

  /** Party lobbies need 2 connected players. Online rooms override this to 3. */
  protected get minConnectedPlayers(): number {
    return MIN_CONNECTED_PLAYERS;
  }

  /** True after the podium is filled. Online rooms read this before an early end. */
  protected get matchIsOver(): boolean {
    return this.matchOver;
  }

  /**
   * Party rooms match seats by typed name. Online rooms override this and
   * match by the verified `client.auth.userId` from ON-8.
   */
  protected isOnlineRoom(): boolean {
    return false;
  }

  /** Seconds an abnormal disconnect keeps its seat. Online rooms override this. */
  protected reconnectGraceSeconds(): number {
    return RECONNECT_GRACE_SECONDS;
  }

  /** Verified `{ userId, displayName }` from online `onAuth`. Party rooms ignore this. */
  protected onlineJoinAuth(client: Client): OnlineJoinAuth | null {
    if (!this.isOnlineRoom()) return null;
    const auth = client.auth as Partial<OnlineJoinAuth> | undefined;
    const userId = typeof auth?.userId === "string" ? auth.userId.trim() : "";
    if (!userId) return null;
    const displayName = typeof auth?.displayName === "string" ? auth.displayName.trim() : "";
    return { userId, displayName };
  }

  /**
   * Party cache keys stay the typed name. Online cache keys are the verified userId.
   * An online seat with no userId is not cached, so a later join cannot inherit it by name.
   */
  private disconnectCacheKey(player: Player): string | undefined {
    if (this.isOnlineRoom()) {
      return player.userId || undefined;
    }
    return player.name.toLowerCase();
  }

  private rememberDisconnectedPlayer(
    player: Player,
    cards: string[],
    cardAcquiredAt: number[],
    cardEarnedRounds: number[],
  ): void {
    const key = this.disconnectCacheKey(player);
    if (!key) return;
    this.disconnectedPlayersCache.set(key, {
      score: player.score,
      drinks: player.drinks,
      cards,
      cardAcquiredAt,
      cardEarnedRounds,
      activeEffects: player.activeEffects || "{}",
      userId: player.userId || undefined,
    });
  }

  onAuth(client: Client, options: any, request: any): any {
    if (this.isOnlineRoom()) {
      // Display names are not unique online. Two accounts may share a name.
      // JWT verification belongs on OnlineRoom.onAuth; seat matching uses userId.
      return true;
    }

    throttleJoinFromAuth({
      context: request,
      partyName: typeof options?.name === "string" ? options.name : undefined,
    });

    const requestedName = options?.name?.trim();
    if (!requestedName) {
      throw new ServerError(400, "Name is required");
    }

    let isTaken = false;
    this.state.players.forEach((p) => {
      if (p.name.toLowerCase() === requestedName.toLowerCase() && p.isConnected) {
        isTaken = true;
      }
    });

    if (isTaken) {
      throw new ServerError(400, `The name "${requestedName}" is already taken! Try another.`);
    }

    return true;
  }

  async onCreate(options: any) {
    // Claim before any await so state exists for callers that do not await onCreate.
    this.initializeRoomIdentity();
    wrapOnMessageWithRateLimit(this, {
      allow: (client, messageType) => this.messageRateLimiter.allow(client, messageType),
    });

    this.onMessage("ready", (client, message) => {
      if (this.matchOver) return;
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      const canReady = (
        this.state.phase === "lobby" ||
        this.state.phase === "chart" ||
        this.state.phase === "wheel" ||
        this.state.phase === "resolution"
      );
      if (canReady) {
        player.isReady = message.isReady;
        if (message?.isReady && player.isConnected) {
          this.markShieldHoldActed(client.sessionId);
        }
      }
      const blocksOnFloor = this.state.phase === "lobby" || this.state.phase === "chart";
      if (canReady && message?.isReady === true && blocksOnFloor && !this.hasEnoughPlayersToStart()) {
        client.send(LOBBY_ERROR_EVENT, notEnoughPlayersError(this.minConnectedPlayers));
      }
      if (canReady) {
        this.onPlayerReadyToggled(player, message?.isReady === true);
      }
      // Remember the press, but do not leave the phase until the extra card is gone.
      if (this.handBlocksActions(player)) return;
      this.checkAllReady();
    });

    // Player-facing host spin is gone. The wheel starts only when every
    // connected player is ready during chart. Ignore leftover clients.
    this.onMessage("start_wheel", () => {});

    this.onMessage(SET_ROUNDS_MESSAGE, (client, message) => {
      const player = this.state.players.get(client.sessionId);
      if (!this.isCurrentHost(player)) {
        client.send(LOBBY_ERROR_EVENT, notHostError());
        return;
      }
      if (this.state.phase !== "lobby") {
        client.send(LOBBY_ERROR_EVENT, roundsLockedError());
        return;
      }
      const rounds = message?.rounds;
      if (!isRoundChoice(rounds)) {
        client.send(LOBBY_ERROR_EVENT, invalidRoundsError());
        return;
      }
      this.state.totalRounds = rounds;
    });

    // Host only, and only after Game Over. A non-host is dropped with no reply,
    // the same as a message that arrives in any other phase.
    this.onMessage(RETURN_TO_LOBBY_MESSAGE, (client) => {
      if (this.state.phase !== "gameover") return;
      const player = this.state.players.get(client.sessionId);
      if (!this.isCurrentHost(player)) return;
      this.returnToLobby();
    });

    this.onMessage("dev_start_wheel", (client, message) => {
      if (!isDevToolsEnabled()) {
        console.warn("[DevTools] dev_start_wheel rejected: dev tools disabled");
        return;
      }
      const player = this.state.players.get(client.sessionId);
      if (player && this.isCurrentHost(player) && this.state.phase === "chart" && !this.matchOver) {
        // Partial selectedPlayers from the dev menu are ignored. Every connected player plays.
        const selectedPlayers = connectedPlayerIds(this.state.players);
        // A round queued by dev_force_betting is a real betting round, so FORCE
        // START goes to Battle Royale with everyone, the same as the wheel.
        const forcedBetting = this.forcedBettingRounds.has(this.displayedRoundNumber());
        if (!this.forceWheelPhase(message?.type, message?.category, selectedPlayers, !forcedBetting)) {
          console.warn("[DevTools] forceWheelPhase failed for dev_start_wheel");
          client.send(LOBBY_ERROR_EVENT, notEnoughPlayersError(this.minConnectedPlayers));
        }
      }
    });

    this.onMessage("dev_award_card", (client, message) => {
      if (!isDevToolsEnabled()) {
        console.warn("[DevTools] dev_award_card rejected: dev tools disabled");
        return;
      }
      const hostPlayer = this.state.players.get(client.sessionId);
      if (!this.isCurrentHost(hostPlayer)) return;

      const targetPlayerId = message.targetPlayerId || client.sessionId;
      const cardId = message.cardId;
      const targetPlayer = this.state.players.get(targetPlayerId);
      if (!targetPlayer || !cardId) return;

      // Playable on this chart. A normal drop still stamps the round in progress
      // and stays locked until the next round. 0 is before round 1, so the lock
      // (`earnedRound >= currentRound`) does not apply. The hand cap still applies.
      if (!this.awardCard(targetPlayer, cardId, 0)) {
        console.warn(`[DevTools] awardCard failed for player ${targetPlayer.name} (hand may be full)`);
        return;
      }

      console.log(`[DevTools] Awarded ${cardId} to ${targetPlayer.name}`);
      const targetClient = this.clients.find(c => c.sessionId === targetPlayerId);
      if (targetClient) {
        targetClient.send("CardAwardedEvent", {
          cardId: cardId,
          earnedRound: targetPlayer.earnedRounds[targetPlayer.earnedRounds.length - 1],
          reason: "DEV OVERRIDE",
          message: `Dev granted you a ${cardId} card!`
        });
      }
    });

    // Queues the next round as a betting round. No payload. The reply goes to
    // the sender only. A failed gate is dropped with no reply, same as the
    // other dev commands.
    this.onMessage("dev_force_betting", (client) => {
      if (!isDevToolsEnabled()) {
        console.warn("[DevTools] dev_force_betting rejected: dev tools disabled");
        return;
      }
      const player = this.state.players.get(client.sessionId);
      if (!this.isCurrentHost(player) || this.matchOver) return;

      const next = this.nextRoundToForce();
      if (this.roundIsBetting(next)) {
        client.send("dev_force_betting_result", { status: "already_betting" });
        return;
      }
      this.forcedBettingRounds.add(next);
      if (this.displayedRoundNumber() === next) {
        this.state.isBettingRound = true;
      }
      client.send("dev_force_betting_result", { status: "queued" });
    });

    this.onMessage("game_action", (client, message) => {
      if (message == null || typeof message !== "object") return;
      if (this.state.phase === "playing" && this.activeGame) {
        this.activeGame.onMessage(client, message, this.state);
      }
    });

    this.onMessage("use_card", (client, message) => {
      const player = this.state.players.get(client.sessionId);
      if (!player || this.handBlocksActions(player)) return;

      const cardId = message.cardId;
      if (typeof cardId !== "string") return;
      const cardIndex = this.indexOfUsableCard(player, cardId);
      if (cardIndex === -1) {
        if (this.ownsCardEarnedThisRound(player, cardId)) {
          const owned = this.indexOfCard(player, cardId);
          client.send("CardErrorEvent", {
            cardId,
            code: "earned_this_round",
            earnedRound: player.earnedRounds[owned],
            message: "This card can't be used until next round.",
          });
        }
        return;
      }

      if (cardId === "RESPIN") {
        // Same silent miss as the phase and lock gates: nothing is sent, and the card stays.
        // A committed result is required. Accepting the play clears it until the replacement spin commits.
        if (
          (this.state.phase === "wheel" || this.state.phase === "chart") &&
          !this.isCardLocked &&
          this.state.wheelLanded
        ) {
          this.isCardLocked = true;
          this.state.wheelLanded = false;
          this.removeCardAt(player, cardIndex);

          // Reset ready status for all players
          this.clearReadyFlags();

          // Broadcast card announcement to all clients
          this.broadcast("CardUsedEvent", {
            userId: client.sessionId,
            playerName: player.name,
            cardId: "RESPIN",
            description: `${player.name} used RESPIN to re-spin the wheel!`,
            message: `${player.name} used RESPIN to re-spin the wheel!`
          });

          // Wait 3 seconds for card popup animation, then trigger wheel spin.
          // Ready presses during the lock must not start a second spin or the countdown.
          setTimeout(() => {
            this.startWheelPhase();
            setTimeout(() => {
              this.isCardLocked = false;
              this.checkAllReady();
            }, 3000);
          }, 3000);
        }
      } else if (cardId === "WILD CARD") {
        if ((this.state.phase === "wheel" || this.state.phase === "chart") && !this.isCardLocked) {
          this.isCardLocked = true;
          this.removeCardAt(player, cardIndex);

          const category = message.category || CATEGORIES[0];
          const betting = this.roundWillBeBetting();
          // A betting round stays Battle Royale. The card can still pick the game.
          // Partial selectedPlayers from older clients are ignored so everyone plays.
          const selectedPlayers = connectedPlayerIds(this.state.players);
          const type = betting ? "BR" : (message.type || "BR");

          // Reset ready status for all players
          this.clearReadyFlags();

          const description = betting
            ? `${player.name} played WILD CARD: ${category} stays Battle Royale.`
            : `${player.name} played WILD CARD: Game set to ${category}!`;

          // Broadcast card announcement to all clients
          this.broadcast("CardUsedEvent", {
            userId: client.sessionId,
            playerName: player.name,
            cardId: "WILD CARD",
            description,
            message: description,
            ...(betting ? { forcedBattleRoyale: true } : {}),
          });

          // Wait 3 seconds for card popup animation, then force wheel state.
          // All-ready must not preempt this play, and the countdown waits until it lands.
          setTimeout(() => {
            this.forceWheelPhase(type, category, selectedPlayers);
            setTimeout(() => {
              this.isCardLocked = false;
              this.checkAllReady();
            }, 3000);
          }, 3000);
        }
      } else if (cardId === "TURBO") {
        if (this.state.phase === "wheel" || this.state.phase === "chart") {
          // Validate participant
          if (!this.state.selectedPlayers.includes(client.sessionId)) {
            return;
          }
          // Validate not excluded game
          if (EXCLUDED_TURBO_GAMES.includes(this.state.currentCategory)) {
            return;
          }

          const earnedRound = player.earnedRounds[cardIndex];
          this.removeCardAt(player, cardIndex);
          let fx: any = {};
          try { fx = JSON.parse(player.activeEffects || "{}"); } catch(e) {}
          fx.turbo = true;
          if (typeof earnedRound === "number") fx.turboEarnedRound = earnedRound;
          player.activeEffects = JSON.stringify(fx);
          this.broadcast("CardUsedEvent", {
            userId: client.sessionId,
            playerName: player.name,
            cardId: "TURBO",
            description: `${player.name} activated TURBO for 1.5x score!`,
            message: `${player.name} activated TURBO for 1.5x score!`
          });
        }
      } else if (cardId === "DOUBLE POINTS") {
        if (this.state.phase === "wheel" || this.state.phase === "chart") {
          // Validate participant
          if (!this.state.selectedPlayers.includes(client.sessionId)) {
            return;
          }

          this.removeCardAt(player, cardIndex);
          let fx: any = {};
          try { fx = JSON.parse(player.activeEffects || "{}"); } catch(e) {}
          fx.doublePoints = true;
          player.activeEffects = JSON.stringify(fx);
          this.broadcast("CardUsedEvent", {
            userId: client.sessionId,
            playerName: player.name,
            cardId: "DOUBLE POINTS",
            description: `${player.name} activated DOUBLE POINTS!`,
            message: `${player.name} activated DOUBLE POINTS!`
          });
        }
      } else if (cardId === "SHIELD") {
        this.applyShield(client.sessionId, message.targetPlayerId);
      }
    });

    this.onMessage("discard_card", (client, message) => {
      const player = this.state.players.get(client.sessionId);
      // Only the open overflow choice may discard. A late pick after the
      // timeout, or a discard with no pending overflow, removes nothing.
      if (!player || !player.pendingDiscard || player.cards.length <= HAND_CAP) return;

      let removed = false;
      if (typeof message.cardIndex === "number" && message.cardIndex >= 0 && message.cardIndex < player.cards.length) {
        removed = this.removeCardAt(player, message.cardIndex);
      } else if (message.cardId) {
        const idx = player.cards.indexOf(message.cardId);
        if (idx !== -1) removed = this.removeCardAt(player, idx);
      }
      if (removed && player.cards.length <= HAND_CAP) {
        this.clearPendingDiscard(player);
        this.checkAllReady();
      }
    });
  }

  /**
   * Party rooms take a unique 4-digit code. Online rooms skip that and keep
   * the matchmaker id so they never expose or generate a party room code.
   */
  protected initializeRoomIdentity(): void {
    if (this.isOnlineRoom()) {
      this.setState(new LobbyState());
      return;
    }
    this.assignUniqueRoomCode();
  }

  /**
   * Pick a 4-digit code no live room holds. The matchmaker listing is written
   * after onCreate, so the code stays reserved until onDispose.
   */
  private assignUniqueRoomCode(): void {
    this.claimedRoomCode = claimRoomCodeNow();
    try {
      this.roomId = this.claimedRoomCode;
      this.setState(new LobbyState());
    } catch (error) {
      this.releaseClaimedRoomCode();
      throw error;
    }
  }

  private releaseClaimedRoomCode() {
    if (this.claimedRoomCode === null) return;
    releaseRoomCode(this.claimedRoomCode);
    this.claimedRoomCode = null;
  }

  onJoin(client: Client, options: any) {
    console.log(client.sessionId, "joined!", redactSensitiveForLog(options));

    const onlineAuth = this.onlineJoinAuth(client);
    const player = new Player();
    player.id = client.sessionId;
    player.name = this.playerDisplayName(client, options);
    if (onlineAuth) player.userId = onlineAuth.userId;
    player.score = 0;
    player.isReady = false;
    player.isConnected = true;

    const nameLower = player.name.toLowerCase();
    const cacheKey = this.isOnlineRoom() ? player.userId : nameLower;

    // Party rooms rejoin by typed name. Online rooms keep one seat per verified
    // userId, including a previous session that is still connected or waiting
    // out reconnect grace.
    let existingPlayerId: string | null = null;
    let rejoined = false;
    this.state.players.forEach((p, sessionId) => {
      if (sessionId === client.sessionId) return;
      if (this.isOnlineRoom()) {
        if (player.userId && p.userId === player.userId) {
          existingPlayerId = sessionId;
        }
        return;
      }
      if (p.isConnected) return;
      if (p.name.toLowerCase() === nameLower) {
        existingPlayerId = sessionId;
      }
    });

    if (existingPlayerId) {
      // Inherit state from the previous session. Host is chosen afterwards,
      // so a stale isHost flag cannot follow the player onto a new session.
      const oldPlayer = this.state.players.get(existingPlayerId);
      if (oldPlayer) {
        if (oldPlayer.userId) player.userId = oldPlayer.userId;
        player.score = oldPlayer.score;
        player.drinks = oldPlayer.drinks;
        player.betWager = oldPlayer.betWager;
        player.betPayout = oldPlayer.betPayout;
        player.betNet = oldPlayer.betNet;
        player.betRank = oldPlayer.betRank;
        this.copyHeldCards(
          player,
          oldPlayer.cards,
          this.cardAcquiredAt.get(existingPlayerId),
          oldPlayer.earnedRounds.toArray(),
        );
        player.activeEffects = oldPlayer.activeEffects;
      }
      this.keepJoinOrder(client.sessionId, existingPlayerId);
      this.moveBettingSeat(existingPlayerId, client.sessionId);
      this.retargetSelectedPlayer(existingPlayerId, client.sessionId);
      this.clearPendingDiscardTimer(existingPlayerId);
      this.cardAcquiredAt.delete(existingPlayerId);
      this.state.players.delete(existingPlayerId);
      this.dropReplacedSeatReservation(existingPlayerId);
      rejoined = true;
      console.log(`[Rejoin] ${player.name} rejoined from previous session ${existingPlayerId}.`);
    } else if (cacheKey && this.disconnectedPlayersCache.has(cacheKey)) {
      // Inherit stats from cache
      const cached = this.disconnectedPlayersCache.get(cacheKey);
      if (cached) {
        player.score = cached.score;
        player.drinks = cached.drinks;
        if (cached.cards && cached.cards.length > 0) {
          this.copyHeldCards(player, cached.cards, cached.cardAcquiredAt, cached.cardEarnedRounds);
        }
        if (cached.activeEffects) {
          player.activeEffects = cached.activeEffects;
        }
      }
      this.disconnectedPlayersCache.delete(cacheKey);
      rejoined = true;
      console.log(`[Rejoin] ${player.name} rejoined from offline cache.`);
    }

    // A rejoin must not restore a hand over the cap. Drop the card held longest, same as the 15s timeout.
    this.discardOldestOverCap(player);
    this.keepJoinOrder(client.sessionId);
    this.state.players.set(client.sessionId, player);
    this.dropDuplicateOnlineUserSeats(client.sessionId, player.userId);
    this.ensureConnectedHost();
    // A joiner is not ready. Re-check so they cannot inherit an all-ready spin.
    this.checkAllReady();
    if (rejoined) this.pushRejoinedGameState(client.sessionId);
  }

  /**
   * Name-rejoin builds a new player and does not copy gameData.
   * The active game, if it cares, writes the live round onto that seat.
   */
  private pushRejoinedGameState(sessionId: string): void {
    if (this.state.phase !== "playing") return;
    this.activeGame?.onPlayerReconnect?.(sessionId, this.state);
  }

  /** Original join position. Unchanged when a grace player reconnects with the same session. */
  joinSequence(sessionId: string): number {
    const order = this.joinOrder.get(sessionId);
    if (order === undefined) throw new Error(`no join sequence for ${sessionId}`);
    return order;
  }

  private keepJoinOrder(sessionId: string, inheritedFrom?: string) {
    if (inheritedFrom) {
      const inherited = this.joinOrder.get(inheritedFrom);
      this.joinOrder.delete(inheritedFrom);
      if (inherited !== undefined) {
        this.joinOrder.set(sessionId, inherited);
        return;
      }
    }
    if (!this.joinOrder.has(sessionId)) {
      this.joinOrder.set(sessionId, this.nextJoinOrder++);
    }
  }

  /** A name rejoin keeps the same seat in the current round's roster. */
  private retargetSelectedPlayer(fromId: string, toId: string) {
    const index = this.state.selectedPlayers.indexOf(fromId);
    if (index !== -1) this.state.selectedPlayers[index] = toId;
  }

  /** A name rejoin keeps the same stake under the new session id. */
  private moveBettingSeat(fromId: string, toId: string) {
    const wager = this.bettingStakes.get(fromId);
    if (wager === undefined) return;
    this.bettingStakes.delete(fromId);
    this.bettingStakes.set(toId, wager);
    const index = this.bettingPlayerIds.indexOf(fromId);
    if (index !== -1) this.bettingPlayerIds[index] = toId;
  }

  /**
   * Pass this player's drink total. Escalation stays on this chain.
   * A second chain elsewhere in the round does not add a drink.
   * A target who already holds a chain keeps one total: the passed amount is added to it.
   * Any other player is a legal target, including a 2v2 teammate and the player who just passed.
   * The shielder cannot target themselves.
   * Returns null, and does not consume the card, when the play is rejected.
   */
  applyShield(sessionId: string, targetPlayerId: string): ShieldPassResult | null {
    if (this.state.phase !== "resolution") return null;

    const player = this.state.players.get(sessionId);
    const targetPlayer = targetPlayerId ? this.state.players.get(targetPlayerId) : undefined;
    if (!player || !targetPlayer || targetPlayerId === sessionId) return null;

    const cardIndex = player.cards.indexOf("SHIELD");
    if (cardIndex === -1) return null;

    const chain = this.state.drinkChains.get(sessionId);
    if (!chain || chain.drinks <= 0) return null;

    const drinksToPass = shieldDrinksToPass(chain.drinks, chain.deflections);
    const heldDrinks = chain.drinks;
    const passedDeflections = chain.deflections + 1;

    this.removeCardAt(player, cardIndex);
    player.drinks = Math.max(0, player.drinks - heldDrinks);
    targetPlayer.drinks += drinksToPass;

    const targetChain = this.state.drinkChains.get(targetPlayerId);
    const mergedDrinks = targetChain ? targetChain.drinks + drinksToPass : drinksToPass;
    const mergedDeflections = targetChain
      ? Math.max(targetChain.deflections, passedDeflections)
      : passedDeflections;

    this.state.drinkChains.delete(sessionId);
    const merged = this.writeDrinkChain(targetPlayerId, mergedDrinks, mergedDeflections);
    this.syncLastLosersFromChains();

    const drinkStr = drinksToPass > 1 ? `${drinksToPass} drinks` : "the drink";
    this.broadcast("CardUsedEvent", {
      userId: sessionId,
      playerName: player.name,
      cardId: "SHIELD",
      targetName: targetPlayer.name,
      targetPlayerId,
      drinkCount: drinksToPass,
      drinksToPass,
      deflections: merged.deflections,
      description: `${player.name} used SHIELD to pass ${drinkStr} to ${targetPlayer.name}!`,
      message: `${player.name} used SHIELD to pass ${drinkStr} to ${targetPlayer.name}!`
    });

    this.markShieldHoldActed(sessionId);
    this.checkAllReady();

    return {
      drinksToPass,
      holderId: targetPlayerId,
      deflections: merged.deflections,
    };
  }

  /** One merged total per player already in lastLosers. Amount is their current count, usually 1. */
  private seedDrinkChains() {
    const counts = new Map<string, number>();
    const order: string[] = [];
    for (const id of this.state.lastLosers.toArray()) {
      if (!counts.has(id)) order.push(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }

    this.state.drinkChains.clear();
    for (const holderId of order) {
      this.writeDrinkChain(holderId, counts.get(holderId) ?? 0, 0);
    }
    this.syncLastLosersFromChains();
  }

  private writeDrinkChain(holderId: string, drinks: number, deflections: number): DrinkChain {
    let chain = this.state.drinkChains.get(holderId);
    if (!chain) {
      chain = new DrinkChain();
      chain.id = holderId;
      chain.holderId = holderId;
      this.state.drinkChains.set(holderId, chain);
    }
    chain.drinks = drinks;
    chain.deflections = deflections;
    chain.drinksToPass = shieldDrinksToPass(drinks, deflections);
    return chain;
  }

  private syncLastLosersFromChains() {
    this.state.lastLosers.clear();
    this.state.drinkChains.forEach((chain) => {
      for (let i = 0; i < chain.drinks; i++) {
        this.state.lastLosers.push(chain.holderId);
      }
    });
  }

  private clearDrinkChains() {
    this.state.drinkChains.clear();
  }

  /**
   * Drop this holder's drink total when their seat is deleted.
   * Called from removePlayer only. A disconnect that still holds the seat,
   * including the 120s reconnect grace, keeps the chain.
   */
  private dropDrinkChain(sessionId: string) {
    let removed = this.state.drinkChains.delete(sessionId);
    const staleIds: string[] = [];
    this.state.drinkChains.forEach((chain, id) => {
      if (chain.holderId === sessionId) staleIds.push(id);
    });
    for (const id of staleIds) {
      this.state.drinkChains.delete(id);
      removed = true;
    }
    if (removed) this.syncLastLosersFromChains();
  }

  private abortGameToChart(reason: string) {
    console.log(`[AbortGame] Aborting game to chart. Reason: ${reason}`);
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.activeGame = null;
    this.isCardLocked = false;
    this.clearDrinkChains();
    this.clearShieldHolds();
    this.state.phase = "chart";
    this.state.wheelLanded = false;
    this.state.timer = 0;
    this.state.selectedPlayers.clear();
    this.state.players.forEach(p => {
      p.isReady = false;
      p.gameData = "{}";
      p.gameScore = 0;
    });
    this.syncReadyCounts();
    this.state.lastWinners.clear();
    this.state.lastLosers.clear();
    this.state.lastGameResult = "";
    // roundCount is unchanged, so the same round is replayed. Clear the pot
    // for that replay. A settlement that already moved points stays put.
    // A queued betting round stays queued, so the replay locks the stake again.
    this.resetBettingAfterAbort();
    this.state.isBettingRound = this.roundIsBetting(upcomingRoundNumber(this.state.roundCount));
  }

  onDispose() {
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.stopPendingDiscardTimers();
    this.clearShieldHolds();
    this.messageRateLimiter.clear();
    // Dispose is an abort: give every stake back before the room goes away. A pot that
    // already settled stays where it was paid. A create that failed before
    // setState has nothing to refund. This is the only onDispose.
    if (this.state) this.resetBettingAfterAbort();
    this.releaseClaimedRoomCode();
  }

  /** Party joins use the name the client sent. Online rooms use the verified profile. */
  protected playerDisplayName(client: Client, options: any): string {
    const onlineAuth = this.onlineJoinAuth(client);
    if (onlineAuth?.displayName) return onlineAuth.displayName;
    return options?.name?.trim() || `Player ${this.state.players.size + 1}`;
  }

  protected hasEnoughPlayersToStart(onlyIds?: readonly string[]): boolean {
    return hasEnoughConnectedPlayers(this.state.players, onlyIds, this.minConnectedPlayers);
  }

  /**
   * Called when the room leaves the waiting lobby for chart.
   * Online rooms lock here so nobody can join mid-match.
   */
  protected onMatchStarted(): void {}

  /**
   * Party rooms ignore ready-up countdown hooks. Online rooms cancel or start
   * the countdown from these.
   */
  protected onPlayerReadyToggled(_player: Player, _isReady: boolean): void {}

  /** Online rooms evaluate the ready-up countdown instead of starting immediately. */
  protected evaluateOnlineReadyUp(): void {}

  /**
   * Leave the waiting lobby for chart. Shared by party start and the online
   * countdown completing.
   */
  protected beginMatchFromLobby(): void {
    // The lobby screen paints these indicators until its navigation effect
    // runs. Clearing isReady in the same patch flashes every one yellow.
    // Send the phase change while everyone is still ready, then clear for
    // the chart ready check. Restart the patch interval so that clear
    // cannot go out on a tick that is already due.
    this.lobbyStartPatch = true;
    try {
      this.state.phase = "chart";
      this.state.startsAt = 0;
      this.state.isBettingRound = this.roundIsBetting(upcomingRoundNumber(this.state.roundCount));
      this.state.wheelLanded = false;
      this.broadcastPatch();
    } finally {
      this.lobbyStartPatch = false;
    }
    this.clearReadyFlags();
    this.resetPlayedCategories();
    // setInterval does not fire early, but the current one may already be due.
    // Restarting it keeps the ready clear off the phase-change packet.
    const patchRate = this.patchRate;
    if (typeof patchRate === "number" && patchRate > 0) {
      this.patchRate = patchRate;
    }
    this.onMatchStarted();
  }

  /**
   * Called when a start is cancelled before gameplay, or the room returns to lobby.
   * Online rooms unlock here so the pool can fill again.
   */
  protected onMatchStartCancelled(): void {}

  /**
   * Re-apply an explicit match lock after a leave. Colyseus unlocks a room that
   * only hit `maxClients` once a seat opens; an in-progress online match must stay closed.
   */
  protected keepMatchLock(): void {}

  /**
   * Host-only actions must use this. True only for the single connected host,
   * so an offline flag cannot change the match length or the dev tools.
   */
  protected isCurrentHost(player: Player | undefined): boolean {
    if (!player?.isHost || !player.isConnected) return false;
    let connectedHosts = 0;
    this.state.players.forEach((candidate) => {
      if (candidate.isConnected && candidate.isHost) connectedHosts += 1;
    });
    return connectedHosts === 1;
  }

  /**
   * Whenever at least one player is connected, exactly one connected player is host.
   * An offline host is cleared as soon as someone connected can take the role.
   * A new host is the earliest-joined connected player. An existing connected host
   * is left in place, so a later reconnect does not steal the role.
   */
  private ensureConnectedHost() {
    const connected: Array<{ player: Player; order: number }> = [];
    this.state.players.forEach((player, sessionId) => {
      if (!player.isConnected) return;
      connected.push({ player, order: this.joinOrder.get(sessionId) ?? Number.MAX_SAFE_INTEGER });
    });
    if (connected.length === 0) return;

    const connectedHosts = connected.filter((entry) => entry.player.isHost);
    let host = connectedHosts.length === 1 ? connectedHosts[0].player : undefined;
    if (!host) {
      connected.sort((a, b) => a.order - b.order);
      host = connected[0].player;
      console.log(`[Host] Promoted ${host.name} to host.`);
    }
    this.state.players.forEach((player) => {
      player.isHost = player === host;
    });
  }

  /**
   * Live sockets plus seat reservations. A reconnect-grace reservation is included,
   * so a full room stays full until that player returns or the grace window ends.
   */
  heldSeatCount(): number {
    const reservedIds = new Set(Object.keys(
      (this as unknown as { _reservedSeats?: Record<string, unknown> })._reservedSeats ?? {},
    ));
    let unreservedGrace = 0;
    for (const sessionId of this.graceSessionIds) {
      const stillSeated = this.clients.some((connected) => connected.sessionId === sessionId);
      if (!stillSeated && !reservedIds.has(sessionId)) unreservedGrace += 1;
    }
    return this.clients.length + reservedIds.size + unreservedGrace;
  }

  isAtSeatCapacity(): boolean {
    return this.heldSeatCount() >= MAX_ROOM_PLAYERS;
  }

  async onLeave(client: Client, code?: number) {
    this.messageRateLimiter.forget(client.sessionId);
    if (this.matchOver) {
      // Game over keeps the seat until return_to_lobby, but the socket is gone.
      // A grace window is not started. The transition drops the seat.
      // Promote a connected host now, while phase is still gameover, so someone
      // can send return_to_lobby. The earliest remaining connected player gets it.
      // hostPlayerId follows that handoff. Reaching gameover does not close anyone.
      const gone = this.state.players.get(client.sessionId);
      if (gone) gone.isConnected = false;
      this.ensureConnectedHost();
      this.state.hostPlayerId = this.connectedHostSessionId();
      this.syncReadyCounts();
      this.keepMatchLock();
      return;
    }
    const player = this.state.players.get(client.sessionId);
    if (!player) return;

    // Disconnect ends the choice the same way a timeout does: drop the card held longest.
    this.discardOldestOverCap(player);
    const cardsArray = player.cards.toArray ? player.cards.toArray() : Array.from(player.cards);
    const cardAcquiredAt = [...(this.cardAcquiredAt.get(player.id) ?? [])];
    const cardEarnedRounds = player.earnedRounds.toArray ? player.earnedRounds.toArray() : Array.from(player.earnedRounds);
    player.isConnected = false;
    this.syncReadyCounts();

    // Check if player was part of the current active game session
    const isMidGame = this.state.phase === "playing" || this.state.phase === "countdown" || this.state.phase === "wheel";
    const isInSelected = this.state.selectedPlayers.includes(client.sessionId);

    if (isMidGame && isInSelected) {
      const remainingSelected = this.state.selectedPlayers
        .toArray()
        .filter(id => id !== client.sessionId && this.state.players.get(id)?.isConnected);

      if (this.state.currentGameType === "BR" && remainingSelected.length >= 2) {
        console.log(`[Disconnect] ${player.name} left BR match. Continuing match with ${remainingSelected.length} players.`);
        const idx = this.state.selectedPlayers.indexOf(client.sessionId);
        if (idx !== -1) {
          this.state.selectedPlayers.splice(idx, 1);
        }
        if (this.activeGame && this.activeGame.onPlayerDisconnect) {
          this.activeGame.onPlayerDisconnect(client.sessionId, this.state);
        }
        if (this.state.phase === "wheel") {
          this.checkAllReady();
        }
      } else {
        console.log(`[Disconnect] ${player.name} left ${this.state.currentGameType} match. Aborting game to chart lobby.`);
        this.abortGameToChart(`Player ${player.name} disconnected`);
      }
    } else {
      this.checkAllReady();
    }

    this.ensureConnectedHost();
    this.keepMatchLock();
    this.onSeatConnectionChanged();

    if (code === CloseCode.CONSENTED) {
      console.log(client.sessionId, "consented leave.");
      // Save stats to cache
      this.rememberDisconnectedPlayer(player, cardsArray, cardAcquiredAt, cardEarnedRounds);
      this.removePlayer(client.sessionId);
    } else {
      // Hold the seat for the whole grace window, including the moment before
      // Colyseus records the reconnection reservation.
      this.graceSessionIds.add(client.sessionId);
      const graceSeconds = this.reconnectGraceSeconds();
      console.log(client.sessionId, `abnormal leave! Waiting ${graceSeconds}s...`);
      try {
        await this.allowReconnection(client, graceSeconds);
        console.log(client.sessionId, "successfully reconnected!");
        player.isConnected = true;
        this.pushRejoinedGameState(client.sessionId);
        this.ensureConnectedHost();
        this.checkAllReady();
      } catch (e) {
        // return_to_lobby already removed this seat and must not cache the old
        // match onto a later join. A grace timeout that still owns the seat
        // saves the player and drops the seat, as before.
        if (!this.state.players.has(client.sessionId)) {
          console.log(client.sessionId, "reconnection cancelled.");
        } else {
          console.log(client.sessionId, "grace period expired!");
          this.rememberDisconnectedPlayer(player, cardsArray, cardAcquiredAt, cardEarnedRounds);
          this.removePlayer(client.sessionId);
        }
      } finally {
        this.graceSessionIds.delete(client.sessionId);
      }
    }
    this.keepMatchLock();
    this.onSeatConnectionChanged();
  }

  /**
   * Called after a disconnect, reconnect, consented leave, or expired grace.
   * Party rooms ignore this. Online rooms re-check the in-match player floor.
   */
  protected onSeatConnectionChanged(): void {}

  /**
   * Drop reconnect-grace reservation for a session that a newer join replaced.
   * The seat is already gone, so the old onLeave must not cache or delete the
   * replacement player.
   */
  private dropReplacedSeatReservation(sessionId: string): void {
    this.graceSessionIds.delete(sessionId);
    this.cancelPendingReconnections(new Set([sessionId]));
  }

  /** Online rooms never keep two `state.players` entries for the same userId. */
  private dropDuplicateOnlineUserSeats(keepSessionId: string, userId: string): void {
    if (!this.isOnlineRoom() || !userId) return;
    const staleIds: string[] = [];
    this.state.players.forEach((seated, sessionId) => {
      if (sessionId !== keepSessionId && seated.userId === userId) staleIds.push(sessionId);
    });
    for (const staleId of staleIds) {
      this.joinOrder.delete(staleId);
      this.clearPendingDiscardTimer(staleId);
      this.cardAcquiredAt.delete(staleId);
      this.state.players.delete(staleId);
      this.dropReplacedSeatReservation(staleId);
    }
  }

  /**
   * The only place a card is awarded into a hand.
   * Stamps `earnedRound` here, before `pushCard`. A Turbo refund may pass the
   * card's original round so the refund is not a new award. Reconnect restores
   * cards through `copyHeldCards` and must not re-stamp them.
   * Returns false when the hand already has its temporary third card; that award is skipped.
   */
  private awardCard(player: Player, cardId: string, earnedRound?: number): boolean {
    if (player.pendingDiscard || player.cards.length > HAND_CAP) {
      console.log(`[awardCard] Skipped ${cardId} for ${player.name}: discard already pending`);
      return false;
    }

    this.pushCard(player, cardId, undefined, earnedRound ?? this.currentRound());
    if (player.cards.length > HAND_CAP) {
      this.beginPendingDiscard(player);
    }
    return true;
  }

  /**
   * Round in progress. `roundCount` ticks at the start of resolution, which is
   * also when specialty cards are dealt, so chart/wheel/countdown/playing are
   * still the next round.
   */
  private currentRound(): number {
    if (this.state.phase === "resolution") return this.state.roundCount;
    return this.state.roundCount + 1;
  }

  private pushCard(player: Player, cardId: string, acquiredAt?: number, earnedRound?: number): void {
    const order = this.orderFor(player);
    while (order.length < player.cards.length) {
      order.push(this.nextAcquiredAt++);
    }
    while (player.earnedRounds.length < player.cards.length) {
      player.earnedRounds.push(0);
    }
    let stamp = acquiredAt;
    if (stamp === undefined) {
      stamp = this.nextAcquiredAt++;
    } else if (stamp >= this.nextAcquiredAt) {
      this.nextAcquiredAt = stamp + 1;
    }
    player.cards.push(cardId);
    order.push(stamp);
    player.earnedRounds.push(earnedRound ?? 0);
  }

  private copyHeldCards(player: Player, cards: ArrayLike<string>, acquiredAt?: number[], earnedRounds?: number[]): void {
    const stamps = acquiredAt ?? [];
    const rounds = earnedRounds ?? [];
    const useStamps = stamps.length === cards.length;
    const useRounds = rounds.length === cards.length;
    for (let i = 0; i < cards.length; i++) {
      this.pushCard(
        player,
        cards[i],
        useStamps ? stamps[i] : undefined,
        useRounds ? rounds[i] : undefined,
      );
    }
  }

  private orderFor(player: Player): number[] {
    let order = this.cardAcquiredAt.get(player.id);
    if (!order) {
      order = [];
      this.cardAcquiredAt.set(player.id, order);
    }
    return order;
  }

  private removeCardAt(player: Player, index: number): boolean {
    if (index < 0 || index >= player.cards.length) return false;
    const order = this.cardAcquiredAt.get(player.id);
    if (order && index < order.length) order.splice(index, 1);
    if (index < player.earnedRounds.length) player.earnedRounds.splice(index, 1);
    player.cards.splice(index, 1);
    while (player.earnedRounds.length > player.cards.length) player.earnedRounds.pop();
    return true;
  }

  private indexOfCard(player: Player, cardId: string): number {
    for (let i = 0; i < player.cards.length; i++) {
      if (player.cards[i] === cardId) return i;
    }
    return -1;
  }

  /** First copy of `cardId` earned in an earlier round. A same-round copy is skipped. */
  private indexOfUsableCard(player: Player, cardId: string): number {
    const round = this.currentRound();
    for (let i = 0; i < player.cards.length; i++) {
      if (player.cards[i] !== cardId) continue;
      if ((player.earnedRounds[i] ?? 0) >= round) continue;
      return i;
    }
    return -1;
  }

  private ownsCardEarnedThisRound(player: Player, cardId: string): boolean {
    const round = this.currentRound();
    for (let i = 0; i < player.cards.length; i++) {
      if (player.cards[i] === cardId && (player.earnedRounds[i] ?? 0) >= round) return true;
    }
    return false;
  }

  /** Keep the round the Turbo was earned so a refund is not a new award. */
  private clearTurboForRefund(fx: Record<string, unknown>): number | undefined {
    const refundRound = typeof fx.turboEarnedRound === "number" ? fx.turboEarnedRound : undefined;
    fx.turbo = false;
    delete fx.turboEarnedRound;
    return refundRound;
  }

  private oldestHeldIndex(player: Player): number {
    const order = this.cardAcquiredAt.get(player.id);
    if (!order || order.length !== player.cards.length || player.cards.length === 0) return 0;
    let oldest = 0;
    for (let i = 1; i < order.length; i++) {
      if (order[i] < order[oldest]) oldest = i;
    }
    return oldest;
  }

  private handBlocksActions(player: Player): boolean {
    return player.pendingDiscard || player.cards.length > HAND_CAP;
  }

  private beginPendingDiscard(player: Player): void {
    player.pendingDiscard = true;
    player.pendingDiscardDeadline = Date.now() + PENDING_DISCARD_MS;
    player.isReady = false;
    this.armPendingDiscard(player);
  }

  private armPendingDiscard(player: Player): void {
    this.clearPendingDiscardTimer(player.id);
    const timer = this.clock.setTimeout(() => {
      this.pendingDiscardTimers.delete(player.id);
      if (this.state.players.get(player.id) !== player) return;
      this.discardOldestOverCap(player);
    }, PENDING_DISCARD_MS);
    this.pendingDiscardTimers.set(player.id, timer);
  }

  private clearPendingDiscardTimer(playerId: string): void {
    const timer = this.pendingDiscardTimers.get(playerId);
    if (!timer) return;
    timer.clear();
    this.pendingDiscardTimers.delete(playerId);
  }

  private clearPendingDiscard(player: Player): void {
    player.pendingDiscard = false;
    player.pendingDiscardDeadline = 0;
    this.clearPendingDiscardTimer(player.id);
  }

  /** No pick (15s timeout, disconnect, or rejoin over the cap): drop the card held the longest. */
  private discardOldestOverCap(player: Player): void {
    const overflow = player.cards.length > HAND_CAP;
    // Clear the choice before the hand changes so a discard_card in this same
    // turn cannot remove a second card.
    this.clearPendingDiscard(player);
    if (!overflow) return;
    while (player.cards.length > HAND_CAP) {
      this.removeCardAt(player, this.oldestHeldIndex(player));
    }
    this.checkAllReady();
  }

  distributeSpecialtyCards() {
    const playerEntries = Array.from(this.state.players.entries()).filter(([, p]) => p.isConnected);
    if (playerEntries.length < 1) return;

    const totalPlayer = playerEntries.length;
    const totalSpecCards = Math.max(1, Math.floor(totalPlayer / 2));
    const pool = specialtyCardDropPool();
    if (pool.length === 0) return;

    const generatedCards: string[] = [];
    for (let i = 0; i < totalSpecCards; i++) {
      generatedCards.push(pool[Math.floor(Math.random() * pool.length)]);
    }
    // Lowest rarity number is rarest, so the first card after this sort goes to last place.
    generatedCards.sort((a, b) => specialtyCardRarity(a) - specialtyCardRarity(b));

    const rankedEntries = [...playerEntries].sort(([, a], [, b]) => {
      if (a.score !== b.score) return a.score - b.score;
      return b.drinks - a.drinks;
    });

    const sendCardAward = (sessionId: string, player: Player, cardId: string, isLastPlace: boolean) => {
      if (!this.awardCard(player, cardId)) return;
      const client = this.clients.find(c => c.sessionId === sessionId);
      if (client) {
        client.send("CardAwardedEvent", {
          cardId,
          earnedRound: player.earnedRounds[player.earnedRounds.length - 1],
          reason: isLastPlace ? "last_place" : "round_reward",
          message: isLastPlace
            ? "UNDERDOG BOOST — You earned the best card for being in last place!"
            : "ROUND REWARD — You earned a specialty card!",
        });
      }
      console.log(`[SpecialtyCard] Card ${cardId} awarded to ${player.name}`);
    };

    const [lastPlaceSessionId, lastPlacePlayer] = rankedEntries[0];
    const rarestCard = generatedCards.shift();
    if (rarestCard && lastPlacePlayer) {
      sendCardAward(lastPlaceSessionId, lastPlacePlayer, rarestCard, true);
    }

    const otherEntries = rankedEntries.filter(([id]) => id !== lastPlaceSessionId);
    for (let i = otherEntries.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [otherEntries[i], otherEntries[j]] = [otherEntries[j], otherEntries[i]];
    }

    let otherIdx = 0;
    while (generatedCards.length > 0) {
      const card = generatedCards.shift()!;
      const [sid, targetPlayer] = otherIdx < otherEntries.length
        ? otherEntries[otherIdx++]
        : [lastPlaceSessionId, lastPlacePlayer];
      sendCardAward(sid, targetPlayer, card, false);
    }
  }

  /**
   * Called just before a seat is deleted. Online rooms mark `leftEarly` here
   * so a consented leave, AFK kick, or expired reconnect grace is recorded.
   */
  protected onPlayerRemoved(_sessionId: string, _player: Player): void {}

  private removePlayer(sessionId: string) {
    const leaving = this.state.players.get(sessionId);
    if (leaving) this.onPlayerRemoved(sessionId, leaving);
    this.joinOrder.delete(sessionId);
    this.clearPendingDiscardTimer(sessionId);
    this.cardAcquiredAt.delete(sessionId);
    this.dropDrinkChain(sessionId);
    this.state.players.delete(sessionId);

    const idx = this.state.selectedPlayers.indexOf(sessionId);
    if (idx !== -1) {
      this.state.selectedPlayers.splice(idx, 1);
    }

    if (this.state.players.size > 0) {
      this.ensureConnectedHost();
    }
    this.shieldHold.delete(sessionId);
    this.syncReadyCounts();
    this.checkAllReady();
  }

  /** Connected ready players over connected players. Disconnected seats are omitted. */
  private syncReadyCounts() {
    let readyCount = 0;
    let connectedCount = 0;
    this.state.players.forEach((player) => {
      if (!player.isConnected) return;
      connectedCount += 1;
      if (player.isReady) readyCount += 1;
    });
    this.state.readyCount = readyCount;
    this.state.connectedCount = connectedCount;
  }

  private clearReadyFlags() {
    this.state.players.forEach((player) => {
      player.isReady = false;
    });
    this.syncReadyCounts();
  }

  checkAllReady() {
    this.syncReadyCounts();
    // The lobby start patch still has everyone ready. Do not spin the wheel from that tick.
    if (this.lobbyStartPatch) return;
    if (this.matchOver) return;
    if (this.clients.length < 1) {
      if (this.isOnlineRoom() && this.state.phase === "lobby") {
        this.evaluateOnlineReadyUp();
      }
      return;
    }
    let allReady = true;

    if (this.state.phase === "wheel" || this.state.phase === "resolution") {
      // ONLY selected connected players need to be ready
      const required = this.state.selectedPlayers.toArray();
      let connectedSelectedCount = 0;
      required.forEach(id => {
        const p = this.state.players.get(id);
        if (p && p.isConnected) {
          connectedSelectedCount++;
          if (this.handBlocksActions(p) || !p.isReady) allReady = false;
        }
      });
      if (connectedSelectedCount === 0) allReady = false;
      // A Shield target who dropped but still has a seat (reconnect grace) keeps
      // resolution open for the decision window. Ready from everyone else does not skip it.
      if (this.state.phase === "resolution" && this.shieldHoldBlocksResolution()) {
        allReady = false;
      }
    } else {
      // Lobby and chart: every connected player must be ready. Disconnected seats do not block.
      let connectedCount = 0;
      this.state.players.forEach((player: Player) => {
        if (player.isConnected) {
          connectedCount++;
          if (this.handBlocksActions(player) || !player.isReady) allReady = false;
        }
      });
      if (connectedCount === 0) allReady = false;
    }

    if (this.isOnlineRoom() && this.state.phase === "lobby") {
      this.evaluateOnlineReadyUp();
      return;
    }

    if (allReady) {
      if (this.state.phase === "lobby") {
        if (!this.hasEnoughPlayersToStart()) {
          return;
        }
        this.beginMatchFromLobby();
      } else if (this.state.phase === "chart") {
        // No timer and no host override. A card play in flight keeps the Wild Card window.
        // roundCount does not change here. The round this spin plays is roundCount + 1.
        // A betting round (a positive multiple of 5, including a final one, or a
        // round queued by dev_force_betting) forces Battle Royale and locks wagers
        // when the wheel starts.
        if (this.isCardLocked || !this.hasEnoughPlayersToStart()) {
          return;
        }
        this.startWheelPhase();
      } else if (this.state.phase === "wheel") {
        if (this.isCardLocked) return;
        this.clearReadyFlags();
        this.startCountdownPhase();
      } else if (this.state.phase === "resolution") {
        // Shields have had the resolution window. Drinks and double points
        // are already applied. The match ends only when this was the last round.
        this.completeRound();
      }
    }
  }

  /**
   * The round on screen. Resolution has already counted itself, so during
   * resolution and gameover the number is `roundCount`. Before that, the
   * spin in progress is `roundCount + 1`.
   */
  private displayedRoundNumber(): number {
    if (this.state.phase === "resolution" || this.state.phase === "gameover") {
      return this.state.roundCount;
    }
    return upcomingRoundNumber(this.state.roundCount);
  }

  /** True when the round on screen is a natural or queued betting round. */
  private roundWillBeBetting(): boolean {
    if (this.matchOver) return false;
    return this.roundIsBetting(this.displayedRoundNumber());
  }

  /**
   * Natural every-5th round, or a round the host queued with `dev_force_betting`.
   */
  private roundIsBetting(round: number): boolean {
    return isBettingRound(round) || this.forcedBettingRounds.has(round);
  }

  /**
   * The round `dev_force_betting` queues.
   * Lobby, chart, resolution, and gameover are between spins, so that round
   * is `roundCount + 1`. Wheel, countdown, and playing are already inside
   * `roundCount + 1`, so the next round is the one after it.
   */
  private nextRoundToForce(): number {
    if (
      this.state.phase === "wheel"
      || this.state.phase === "countdown"
      || this.state.phase === "playing"
    ) {
      return this.state.roundCount + 2;
    }
    return upcomingRoundNumber(this.state.roundCount);
  }

  /**
   * Resolution is finished, including Shield. `roundCount` was already
   * incremented when this resolution started. The final round fills the
   * podium and closes. Any earlier round returns to the chart with the
   * same `roundCount`. An unsettled betting round returns its stakes first.
   */
  private completeRound(): void {
    if (this.matchOver) return;
    const settled = this.bettingSettled;
    if (this.bettingLocked && !this.bettingSettled) {
      this.refundTrackedStakes("unresolved");
    }
    this.clearReadyFlags();
    this.bettingLocked = false;
    this.bettingSettled = false;
    this.bettingPlayerIds = [];
    this.bettingStakes.clear();
    this.clearShieldHolds();
    if (this.state.roundCount >= this.state.totalRounds) {
      this.state.isBettingRound = this.roundIsBetting(this.state.roundCount);
      this.forcedBettingRounds.delete(this.state.roundCount);
      if (!settled) this.resetBettingDisplay();
      this.endMatch();
      return;
    }
    this.forcedBettingRounds.delete(this.state.roundCount);
    this.resetBettingDisplay();
    this.state.phase = "chart";
    this.state.isBettingRound = this.roundIsBetting(upcomingRoundNumber(this.state.roundCount));
    this.state.wheelLanded = false;
  }

  private fillPodium(): GameOverPayload {
    const ranked: RankedPlayer[] = [];
    // Rank every seat still in the room. A player connected at Game Over is
    // included. A reconnect-grace seat is disconnected but not removed, so it
    // keeps its place and its points. A consented leave, or a grace window
    // that already expired, has already deleted that player.
    this.state.players.forEach((player, sessionId) => {
      ranked.push({ id: sessionId, name: player.name, score: player.score });
    });
    const standings = buildStandings(ranked);
    const seats = buildPodium(ranked);
    const hostPlayerId = this.connectedHostSessionId();
    this.state.hostPlayerId = hostPlayerId;
    this.state.standings.clear();
    for (const row of standings) {
      const entry = new StandingEntry();
      entry.sessionId = row.sessionId;
      entry.name = row.name;
      entry.points = row.points;
      entry.place = row.place;
      entry.tied = row.tied;
      this.state.standings.push(entry);
    }
    this.state.podium.clear();
    for (const seat of seats) {
      const entry = new PodiumEntry();
      entry.place = seat.place;
      entry.playerId = seat.playerId;
      entry.name = seat.name;
      entry.score = seat.score;
      this.state.podium.push(entry);
    }
    return {
      roundCount: this.state.roundCount,
      totalRounds: this.state.totalRounds,
      podium: seats,
      standings,
      hostPlayerId,
    };
  }

  /** Session id of the one connected host, or "" when nobody is connected. */
  private connectedHostSessionId(): string {
    let hostPlayerId = "";
    this.state.players.forEach((player, sessionId) => {
      if (player.isConnected && player.isHost) hostPlayerId = sessionId;
    });
    return hostPlayerId;
  }

  /**
   * Put gameover and the podium into room state, push that patch, then the
   * GameOverEvent. The room stays open on the same code so the host can send
   * `return_to_lobby`. Nothing here calls `disconnect()` or `client.leave()`.
   * The code is released when the room actually disposes.
   * Online rooms also call this for an early end.
   */
  protected endMatch(): void {
    if (this.matchOver) return;
    // The podium snapshot keeps one connected host. Later leaves during
    // gameover mark the seat disconnected and promote a connected host.
    this.ensureConnectedHost();
    this.matchOver = true;
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.activeGame = null;
    this.isCardLocked = false;
    const payload = this.fillPodium();
    this.state.phase = "gameover";
    this.broadcastPatch();
    this.broadcast(GAME_OVER_EVENT, payload);
  }

  /**
   * Game over → waiting lobby of this same room.
   * Absent seats, including a reconnect-grace reservation, are dropped first.
   * Per-game fields reset in the same patch as `phase = "lobby"`. Ready flags
   * stay as they were in that patch and clear on the next one, so the lobby
   * indicators cannot flash (same split as the lobby → chart start).
   */
  private returnToLobby(): void {
    if (this.state.phase !== "gameover") return;

    this.dropAbsentSeats();
    this.resetPerGameState();
    this.state.phase = "lobby";
    this.broadcastPatch();
    this.clearReadyFlags();
    // A patch tick that is already due must not carry the ready clear.
    const patchRate = this.patchRate;
    if (typeof patchRate === "number" && patchRate > 0) {
      this.patchRate = patchRate;
    }
    this.matchOver = false;
    this.onMatchStartCancelled();
    console.log("[Lobby] Returned to the waiting lobby.");
  }

  /** Seats with no live socket, including reconnect grace. No ghost roster. */
  private dropAbsentSeats(): void {
    const live = new Set<string>();
    for (const client of this.clients) live.add(client.sessionId);

    const absent: string[] = [];
    this.state.players.forEach((player, sessionId) => {
      if (!player.isConnected || this.graceSessionIds.has(sessionId) || !live.has(sessionId)) {
        absent.push(sessionId);
      }
    });

    const dropping = new Set(absent);
    for (const sessionId of absent) {
      this.graceSessionIds.delete(sessionId);
      const client = this.clients.find((entry) => entry.sessionId === sessionId);
      if (client) this.clients.delete(client);
      if (this.state.players.has(sessionId)) this.removePlayer(sessionId);
    }
    this.cancelPendingReconnections(dropping);
    this.disconnectedPlayersCache.clear();
    this.ensureConnectedHost();
  }

  /**
   * Reject grace reconnections and clear their seat timers.
   * The seat is already gone, so the onLeave catch must not cache the match.
   */
  private cancelPendingReconnections(sessionIds: ReadonlySet<string>): void {
    const internal = this as unknown as {
      _reconnections: Record<string, [string, { reject: (reason?: unknown) => void }]>;
      _reservedSeatTimeouts: Record<string, ReturnType<typeof setTimeout>>;
    };
    for (const sessionId of sessionIds) {
      const timer = internal._reservedSeatTimeouts?.[sessionId];
      if (timer) clearTimeout(timer);
    }
    for (const entry of Object.values(internal._reconnections ?? {})) {
      if (!entry || !sessionIds.has(entry[0])) continue;
      entry[1].reject(false);
    }
  }

  /**
   * Fresh match on the seats that stayed. Does not touch phase, ready flags,
   * names, host, or the room code. `score` is the coin total; a new seat
   * starts at 0, matching onJoin.
   */
  private resetPerGameState(): void {
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.activeGame = null;
    this.isCardLocked = false;
    this.lobbyStartPatch = false;
    this.stopPendingDiscardTimers();
    this.clearShieldHolds();
    this.clearDrinkChains();
    this.bettingLocked = false;
    this.bettingSettled = false;
    this.bettingPlayerIds = [];
    this.bettingStakes.clear();
    this.forcedBettingRounds.clear();
    this.disconnectedPlayersCache.clear();
    this.cardAcquiredAt.clear();
    this.nextAcquiredAt = 1;
    this.resetPlayedCategories();

    this.state.currentGameType = "";
    this.state.currentCategory = "";
    this.state.selectedPlayers.clear();
    this.state.timer = 0;
    this.state.lastWinners.clear();
    this.state.lastLosers.clear();
    this.state.lastGameResult = "";
    this.state.roundCount = 0;
    this.state.podium.clear();
    this.state.standings.clear();
    this.state.hostPlayerId = "";
    this.state.isBettingRound = false;
    this.state.bettingPot = 0;
    this.state.bettingRefunded = false;
    this.state.wheelLanded = false;
    this.state.endedEarly = false;

    this.state.players.forEach((player) => {
      player.score = 0;
      player.drinks = 0;
      player.gameScore = 0;
      player.gameData = "";
      player.cards.clear();
      player.earnedRounds.clear();
      player.activeEffects = "";
      player.betWager = 0;
      player.betPayout = 0;
      player.betNet = 0;
      player.betRank = 0;
      player.pendingDiscard = false;
      player.pendingDiscardDeadline = 0;
    });
  }

  /**
   * Current drink holders who still have a Shield and can deflect.
   * A disconnected one who is still in `players` is seated (grace). Removing the seat ends the hold.
   */
  private currentShieldTargets(): string[] {
    const ids: string[] = [];
    this.state.drinkChains.forEach((chain) => {
      const player = this.state.players.get(chain.holderId);
      if (!player || chain.drinks <= 0) return;
      if (player.cards.indexOf("SHIELD") === -1) return;
      ids.push(chain.holderId);
    });
    return ids;
  }

  private shieldHoldBlocksResolution(): boolean {
    const now = Date.now();
    const targets = new Set(this.currentShieldTargets());
    for (const id of [...this.shieldHold.keys()]) {
      if (!this.state.players.has(id) || !targets.has(id)) this.shieldHold.delete(id);
    }
    for (const id of targets) {
      const player = this.state.players.get(id);
      if (!player || player.isConnected) continue;
      if (!this.shieldHold.has(id)) {
        this.shieldHold.set(id, { deadline: now + SHIELD_DECISION_MS, acted: false });
      }
    }

    let blocking = false;
    for (const [id, hold] of this.shieldHold) {
      const player = this.state.players.get(id);
      if (!player || !targets.has(id)) continue;
      if (player.isConnected && player.isReady) hold.acted = true;
      if (hold.acted || now >= hold.deadline) continue;
      blocking = true;
    }
    if (blocking) this.armShieldHoldTimer();
    else if (this.shieldHoldTimer) {
      clearTimeout(this.shieldHoldTimer);
      this.shieldHoldTimer = null;
    }
    return blocking;
  }

  private markShieldHoldActed(sessionId: string) {
    const hold = this.shieldHold.get(sessionId);
    if (hold) hold.acted = true;
  }

  private armShieldHoldTimer() {
    let soonest = Infinity;
    for (const hold of this.shieldHold.values()) {
      if (!hold.acted && hold.deadline < soonest) soonest = hold.deadline;
    }
    if (!Number.isFinite(soonest)) return;
    if (this.shieldHoldTimer) clearTimeout(this.shieldHoldTimer);
    const delay = Math.max(0, soonest - Date.now());
    this.shieldHoldTimer = setTimeout(() => {
      this.shieldHoldTimer = null;
      this.checkAllReady();
    }, delay);
  }

  private clearShieldHolds() {
    this.shieldHold.clear();
    if (this.shieldHoldTimer) {
      clearTimeout(this.shieldHoldTimer);
      this.shieldHoldTimer = null;
    }
  }

  private resetPlayedCategories(): void {
    this.playedCategories.clear();
    this.lastPlayedCategory = null;
  }

  /**
   * Record the category that is about to be played. Called from countdown and
   * play so a Respin or Wild Card skip does not burn the unused spin.
   */
  private markCurrentCategoryPlayed(): void {
    const category = this.state.currentCategory;
    if (!category) return;
    this.playedCategories.add(category);
    this.lastPlayedCategory = category;
  }

  /**
   * Unplayed mini-games for this spin. After every category has been played,
   * the pool refills except for `lastPlayedCategory` so round 12 cannot repeat
   * on round 13. A Respin drops the just-spun category when another option remains.
   * Respin calls this while `phase` is still `wheel` and `currentCategory` is set.
   */
  private pickWheelCategory(): string {
    const pendingCategory = this.state.currentCategory;
    const isRespin = pendingCategory !== "" && this.state.phase === "wheel";

    let remaining = CATEGORIES.filter((category) => !this.playedCategories.has(category));
    if (remaining.length === 0) {
      this.playedCategories.clear();
      remaining = CATEGORIES.filter((category) => category !== this.lastPlayedCategory);
      if (remaining.length === 0) remaining = [...CATEGORIES];
    } else if (this.lastPlayedCategory && !this.playedCategories.has(this.lastPlayedCategory)) {
      // Refill clears the set before the new round starts. Keep the previous
      // round out of a Respin until that new category is marked played.
      const withoutLast = remaining.filter((category) => category !== this.lastPlayedCategory);
      if (withoutLast.length > 0) remaining = withoutLast;
    }

    if (isRespin) {
      const withoutSpun = remaining.filter((category) => category !== pendingCategory);
      if (withoutSpun.length > 0) remaining = withoutSpun;
    }

    return remaining[Math.floor(Math.random() * remaining.length)];
  }

  startWheelPhase(): boolean {
    if (this.matchOver) return false;
    const contestantIds = connectedPlayerIds(this.state.players);
    if (!this.hasEnoughPlayersToStart()) {
      return false;
    }

    const betting = this.roundWillBeBetting();
    // 2v2 is a 50/50 draw only when exactly 4 players are connected. Every other
    // roster size stays Battle Royale. Non-2v2 games fall back to BR.
    let drawnType = "BR";
    if (!betting && contestantIds.length === 4) {
      drawnType = GAME_TYPES[Math.floor(Math.random() * GAME_TYPES.length)];
    }
    const category = this.pickWheelCategory();
    const gameType = this.resolveGameType(drawnType, category, contestantIds.length, betting);

    // Chart readiness must not carry into the post-wheel Ready to Play step.
    // A Wild Card or Respin lock stays until its own timer clears it.
    this.clearReadyFlags();
    this.clearDrinkChains();
    this.clearShieldHolds();
    this.state.phase = "wheel";
    this.state.currentGameType = gameType;
    this.state.currentCategory = category;

    // Refund any active Turbo cards if category is excluded
    if (EXCLUDED_TURBO_GAMES.includes(this.state.currentCategory)) {
      this.state.players.forEach(p => {
        if (p.activeEffects) {
          try {
            const fx = JSON.parse(p.activeEffects);
            if (fx.turbo) {
              const refundRound = this.clearTurboForRefund(fx);
              p.activeEffects = JSON.stringify(fx);
              this.awardCard(p, "TURBO", refundRound);
            }
          } catch(e) {}
        }
      });
    }

    this.state.selectedPlayers.clear();
    this.pickWheelContestants(contestantIds, contestantIds.length).forEach(id => this.state.selectedPlayers.push(id));
    this.lockBettingStakes();
    this.state.wheelLanded = true;

    this.broadcast("SpinWheelEvent", {
      type: this.state.currentGameType,
      category: this.state.currentCategory,
      selectedPlayers: this.state.selectedPlayers.toArray()
    });
    this.onWheelContestantsChosen();
    return true;
  }

  /**
   * Shuffle contestants, then take the first `requiredPlayers`.
   * Everyone connected currently plays, so the shuffle randomizes 2v2 teams.
   */
  protected pickWheelContestants(contestantIds: string[], requiredPlayers: number): string[] {
    const ids = [...contestantIds];
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    return ids.slice(0, requiredPlayers);
  }

  /** Called after a wheel commits contestants. Online rooms record fair turns here. */
  protected onWheelContestantsChosen(): void {}

  /**
   * Stop a live mini-game and return an unsettled betting pot before an early end.
   * Party rooms do not call this.
   */
  protected prepareEarlyMatchEnd(): void {
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.activeGame = null;
    this.isCardLocked = false;
    if (this.bettingLocked && !this.bettingSettled) {
      this.refundTrackedStakes("unresolved");
    }
    this.bettingLocked = false;
    this.bettingSettled = false;
    this.bettingPlayerIds = [];
    this.bettingStakes.clear();
    this.clearShieldHolds();
  }

  /**
   * Incoming "1v1" from older clients, the dev menu, or a Wild Card becomes BR.
   * "2v2" stays only with exactly 4 connected players on a game that supports teams.
   */
  private resolveGameType(requested: unknown, category: string, connectedCount: number, betting: boolean): string {
    if (betting) return "BR";
    if (
      requested === "2v2"
      && connectedCount === 4
      && !NON_2V2_CATEGORIES.includes(category)
    ) {
      return "2v2";
    }
    return "BR";
  }

  forceWheelPhase(type: string, category: string, _selectedPlayerIds: string[], devOverride = false): boolean {
    if (this.matchOver) return false;
    // Partial rosters are ignored. Every connected player plays.
    const betting = this.roundWillBeBetting();
    const contestantIds = connectedPlayerIds(this.state.players);
    const minPlayers = devOverride ? 1 : this.minConnectedPlayers;
    if (contestantIds.length < minPlayers) {
      return false;
    }

    const gameType = this.resolveGameType(type, category, contestantIds.length, betting);

    // A Wild Card or dev spin also opens a fresh Ready to Play step.
    // The card lock stays until its own timer clears it.
    this.clearReadyFlags();
    this.clearDrinkChains();
    this.clearShieldHolds();
    this.state.phase = "wheel";
    this.state.currentGameType = gameType;
    this.state.currentCategory = category;

    // Refund any active Turbo cards if category is excluded
    if (EXCLUDED_TURBO_GAMES.includes(this.state.currentCategory)) {
      this.state.players.forEach(p => {
        if (p.activeEffects) {
          try {
            const fx = JSON.parse(p.activeEffects);
            if (fx.turbo) {
              const refundRound = this.clearTurboForRefund(fx);
              p.activeEffects = JSON.stringify(fx);
              this.awardCard(p, "TURBO", refundRound);
            }
          } catch(e) {}
        }
      });
    }

    this.state.selectedPlayers.clear();
    const roster = gameType === "2v2"
      ? this.pickWheelContestants(contestantIds, contestantIds.length)
      : contestantIds;
    roster.forEach(id => this.state.selectedPlayers.push(id));
    this.lockBettingStakes();
    this.state.wheelLanded = true;

    this.broadcast("SpinWheelEvent", {
      type: this.state.currentGameType,
      category: this.state.currentCategory,
      selectedPlayers: this.state.selectedPlayers.toArray()
    });
    this.onWheelContestantsChosen();
    return true;
  }

  startCountdownPhase() {
    this.markCurrentCategoryPlayed();
    this.isCardLocked = false;
    this.state.phase = "countdown";
    this.state.timer = countdownPhaseSeconds();

    this.gameLoopInterval = setInterval(() => {
      this.state.timer--;
      if (this.state.timer <= 0) {
        clearInterval(this.gameLoopInterval);
        if (this.state.phase === "countdown") {
          this.startPlayingPhase();
        }
      }
    }, gameTickMs());
  }

  startPlayingPhase() {
    this.markCurrentCategoryPlayed();
    this.state.phase = "playing";
    this.state.timer = defaultPlayingTimerSeconds();

    // Reset player gameData to prevent stale state propagation from previous rounds
    this.state.players.forEach(p => {
      p.gameData = "{}";
    });

    switch (this.state.currentCategory) {
      case "Tapping Race":
        this.activeGame = new TappingRace();
        break;
      case "Math Problem":
        this.activeGame = new MathProblem();
        this.state.timer = playingTimerSecondsForCategory("Math Problem");
        break;
      case "Hot Potato":
        this.activeGame = new HotPotato();
        break;
      case "Lumber Cut":
        this.activeGame = new LumberCut();
        break;
      case "Trivia":
        this.activeGame = new Trivia();
        this.state.timer = playingTimerSecondsForCategory("Trivia");
        break;
      case "Cyclone":
        this.activeGame = new Cyclone();
        this.state.timer = playingTimerSecondsForCategory("Cyclone");
        break;
      case "Balloon Inflate":
        this.activeGame = new BalloonInflate();
        this.state.timer = playingTimerSecondsForCategory("Balloon Inflate");
        break;
      case "Simon Says":
        this.activeGame = new SimonSays();
        this.state.timer = playingTimerSecondsForCategory("Simon Says");
        break;
      case "Scrabble":
        this.activeGame = new Scrabble();
        this.state.timer = playingTimerSecondsForCategory("Scrabble");
        break;
      case "Screen Painting":
        this.activeGame = new ScreenPainting();
        this.state.timer = playingTimerSecondsForCategory("Screen Painting");
        break;
      case "Perfection":
        this.activeGame = new Perfection();
        this.state.timer = playingTimerSecondsForCategory("Perfection");
        break;
      case "Stake Your Claim":
        this.activeGame = new StakeYourClaim();
        // Intro, the 10s pick window, and reveal own the clock. Hold it off the 20s default.
        this.state.timer = playingTimerSecondsForCategory("Stake Your Claim");
        break;
      default:
        this.activeGame = new TappingRace();
    }

    if (this.activeGame) {
      this.activeGame.onInit(this.state);
    }

    this.gameLoopInterval = setInterval(() => {
      this.state.timer--;

      if (this.activeGame) {
        this.activeGame.onTick(this.state);
      }

      if (this.state.timer < -1) {
        clearInterval(this.gameLoopInterval);
        this.applyActiveGameResult();

        // Give clients 3 seconds to view the end-state/results of the game 
        // BEFORE shifting to the resolution scoreboard phase
        setTimeout(() => {
          if (this.state.phase === "playing") {
            this.activeGame = null;
            this.startResolutionPhase();
          }
        }, postGameWaitMs());
      }
    }, gameTickMs());
  }

  /**
   * Games report who won, who drinks, and how much each contestant did.
   * A non-betting round uses dev's no-action helper, then +3 / +1 drink.
   * A betting round pays the pot instead of +3. Nobody acting refunds that pot.
   */
  applyActiveGameResult() {
    if (!this.activeGame) return;
    const result = apply2v2WinnerSafetyNet(this.state, this.activeGame.onEnd(this.state));
    if (this.roundWillBeBetting()) {
      this.state.isBettingRound = true;
      if (!this.bettingLocked) this.lockBettingStakes();
      this.settleBetting(result);
      return;
    }
    scoreGameResult(this.state, result);
  }

  startResolutionPhase() {
    this.isCardLocked = false;
    this.clearShieldHolds();
    this.state.phase = "resolution";
    // One increment, here only. Master and the earned-round lock both read
    // this as "resolution N has started" before cards are dealt.
    this.state.roundCount += 1;
    this.state.isBettingRound = this.roundIsBetting(this.state.roundCount);

    // Double Points adds another +3 on top of the standard +3.
    // A settled betting round already doubled the pot share at settlement, so
    // it does not add a further +3. An unsettled resolution still doubles.
    if (!this.bettingSettled) {
      applyDoublePoints(this.state);
    }

    // Check if roundCount is a multiple of 3 to distribute cards
    if (this.state.roundCount > 0 && this.state.roundCount % 3 === 0) {
      this.distributeSpecialtyCards();
    }

    // Reset activeEffects for all players at end of round
    this.state.players.forEach(p => {
      p.activeEffects = "";
    });

    this.seedDrinkChains();
  }

  private stopPendingDiscardTimers(): void {
    for (const timer of this.pendingDiscardTimers.values()) timer.clear();
    this.pendingDiscardTimers.clear();
  }

  /**
   * Take min(3, points) from each connected contestant. Called once when the
   * betting round's wheel first starts. A respin or wild-card replacement
   * does not take the stake again. Points leave `score` immediately so the
   * pot and the scores stay consistent during the round.
   */
  private lockBettingStakes(): void {
    const round = this.displayedRoundNumber();
    if (!this.roundIsBetting(round) || this.bettingLocked) return;
    this.state.isBettingRound = true;

    const ids: string[] = [];
    const wagers: BettingWagerView[] = [];
    let pot = 0;
    this.bettingStakes.clear();
    this.state.selectedPlayers.forEach((id) => {
      const player = this.state.players.get(id);
      if (!player || !player.isConnected) return;
      const wager = wagerForPoints(player.score);
      player.score -= wager;
      player.betWager = wager;
      player.betPayout = 0;
      player.betNet = -wager;
      player.betRank = 0;
      pot += wager;
      ids.push(id);
      this.bettingStakes.set(id, wager);
      wagers.push({ playerId: id, name: player.name, wager });
    });

    this.bettingLocked = true;
    this.bettingSettled = false;
    this.bettingPlayerIds = ids;
    this.state.bettingPot = pot;
    this.state.bettingRefunded = false;

    const payload: BettingRoundPayload = {
      roundCount: round,
      pot,
      mode: "BR",
      wagers,
    };
    this.broadcast(BETTING_ROUND_EVENT, payload);
  }

  /**
   * Pay the pot from the mini-game's placement, or return every wager when
   * nobody acted. `applyNoActionRound` drops a reported win when every
   * action score is 0, including Lumber Cut at 0 pairs and a Turbo point on
   * a blank Math or Trivia board. Drinks still apply. There is no +3.
   */
  private settleBetting(result: GameResult): void {
    if (this.bettingSettled) return;
    this.bettingSettled = true;
    const resolved = applyNoActionRound(this.state, result);
    const seated = this.bettingPlayerIds.filter((id) => this.state.players.has(id));

    if (isNoActionResult(resolved)) {
      // No winner, so every seat still in the room ties for the refund,
      // including a player waiting out reconnect grace. Standings omit that
      // seat (they left the active list) and would otherwise rank them 2nd.
      const ranks = new Map<string, number>();
      for (const id of seated) ranks.set(id, 1);
      this.refundSeatedStakes("no-action", false, ranks);
      for (const id of seated) {
        const player = this.state.players.get(id);
        if (player) player.drinks += 1;
      }
      return;
    }

    const placements = standingsForPlayers(seated, resolved, this.state.lastGameResult);
    // Every seat still in the round shares the pot by rank, including a
    // wager of 0. Rank weights do not depend on the wager, so a broke winner
    // takes the largest share. The pot is only what was locked (min(3, score)
    // each), including a leaver's stake that stayed behind. A refund is only
    // for no-action or an abort, and that path still returns each seat its
    // own stake.
    const shares = splitPot(placements, this.state.bettingPot);
    this.applyBettingDrinks(placements);

    const payouts: BettingPayoutView[] = [];
    for (const share of shares) {
      const player = this.state.players.get(share.playerId);
      if (!player) continue;
      const wager = this.bettingStakes.get(share.playerId) ?? player.betWager;
      // Real payouts only. Double Points doubles a positive splitPot share
      // here, while activeEffects is still set. Resolution later clears the
      // card the same way a non-betting round does, and skips the flat +3.
      const payout = bettingPayoutWithDoublePoints(share.payout, player.activeEffects);
      player.score += payout;
      player.betPayout = payout;
      player.betNet = payout - wager;
      player.betRank = share.rank;
      payouts.push({
        playerId: share.playerId,
        name: player.name,
        wager,
        payout,
        net: player.betNet,
        rank: share.rank,
      });
    }
    this.state.bettingRefunded = false;
    this.broadcastBettingPayout("payout", false, payouts);
  }

  /**
   * Battle Royale drinks: everyone tied for the top placement is 1st and does
   * not drink.
   */
  private applyBettingDrinks(placements: Placement[]): void {
    let top = Number.NEGATIVE_INFINITY;
    for (const placement of placements) {
      if (placement.standing > top) top = placement.standing;
    }
    for (const placement of placements) {
      if (placement.standing === top) continue;
      const player = this.state.players.get(placement.playerId);
      if (player) player.drinks += 1;
    }
  }

  /**
   * Give the pot back to players who still hold a seat, including grace.
   * Each gets their own stake, plus a largest-remainder share of whatever
   * seats that left for good had staked. That share is proportional to the
   * stake still in the room. If nobody remaining staked, the leavers' stakes
   * are split equally and leftover points follow selection order.
   * The leaver is not paid. The payouts add up to the original pot.
   * `ranks` is the competition place when this refund still has a board.
   */
  private refundSeatedStakes(
    reason: BettingPayoutReason,
    clearWager: boolean,
    ranks?: ReadonlyMap<string, number>,
  ): void {
    const seated: Array<{ id: string; player: Player; wager: number; order: number }> = [];
    let leaverPot = 0;
    let order = 0;
    for (const [id, wager] of this.bettingStakes) {
      const player = this.state.players.get(id);
      if (!player) {
        leaverPot += wager;
        continue;
      }
      seated.push({ id, player, wager, order });
      order += 1;
    }

    const bonus = new Map<string, number>();
    const seatedStake = seated.reduce((sum, seat) => sum + seat.wager, 0);
    if (leaverPot > 0 && seated.length > 0 && seatedStake === 0) {
      const base = Math.floor(leaverPot / seated.length);
      let leftover = leaverPot - base * seated.length;
      for (const seat of seated) {
        const extra = leftover > 0 ? 1 : 0;
        if (leftover > 0) leftover -= 1;
        bonus.set(seat.id, base + extra);
      }
    } else if (leaverPot > 0 && seatedStake > 0) {
      const rows = seated.map((seat) => {
        const numerator = leaverPot * seat.wager;
        return {
          ...seat,
          floor: Math.floor(numerator / seatedStake),
          remainder: numerator % seatedStake,
        };
      });
      let leftover = leaverPot - rows.reduce((sum, row) => sum + row.floor, 0);
      const byRemainder = [...rows].sort((a, b) => {
        if (a.remainder !== b.remainder) return b.remainder - a.remainder;
        return a.order - b.order;
      });
      for (const row of byRemainder) {
        if (leftover <= 0) break;
        if (row.wager === 0) continue;
        bonus.set(row.id, (bonus.get(row.id) ?? 0) + row.floor + 1);
        leftover -= 1;
      }
      for (const row of rows) {
        if (!bonus.has(row.id)) bonus.set(row.id, row.floor);
      }
    }

    const payouts: BettingPayoutView[] = [];
    let returned = 0;
    for (const seat of seated) {
      const payout = seat.wager + (bonus.get(seat.id) ?? 0);
      const rank = ranks?.get(seat.id) ?? 0;
      seat.player.score += payout;
      seat.player.betPayout = payout;
      seat.player.betNet = payout - seat.wager;
      seat.player.betRank = rank;
      if (clearWager) {
        seat.player.betWager = 0;
        seat.player.betPayout = 0;
        seat.player.betNet = 0;
      }
      returned += payout;
      payouts.push({
        playerId: seat.id,
        name: seat.player.name,
        wager: seat.wager,
        payout,
        net: payout - seat.wager,
        rank,
      });
    }
    this.state.bettingPot = returned;
    this.state.bettingRefunded = reason === "no-action";
    this.broadcastBettingPayout(reason, true, payouts);
  }

  private refundTrackedStakes(reason: Extract<BettingPayoutReason, "aborted" | "unresolved">): void {
    this.refundSeatedStakes(reason, true);
    this.state.bettingPot = 0;
    this.state.bettingRefunded = false;
  }

  /**
   * Abort puts the room back on the same round. An unsettled pot is returned
   * to whoever still has a seat. A pot that already settled stays in the
   * scores, and the replay locks a new stake from those scores. Neither path
   * pays the old result again.
   */
  private resetBettingAfterAbort(): void {
    if (this.bettingLocked && !this.bettingSettled) {
      this.refundTrackedStakes("aborted");
    }
    this.bettingLocked = false;
    this.bettingSettled = false;
    this.bettingPlayerIds = [];
    this.bettingStakes.clear();
    this.resetBettingDisplay();
  }

  private broadcastBettingPayout(
    reason: BettingPayoutReason,
    refunded: boolean,
    payouts: BettingPayoutView[],
  ): void {
    const payload: BettingPayoutPayload = {
      roundCount: this.displayedRoundNumber(),
      pot: this.state.bettingPot,
      refunded,
      reason,
      payouts,
    };
    this.broadcast(BETTING_PAYOUT_EVENT, payload);
  }

  /** Clear the pot display. Does not move points. */
  private resetBettingDisplay(): void {
    this.state.bettingPot = 0;
    this.state.bettingRefunded = false;
    this.state.players.forEach((player) => {
      player.betWager = 0;
      player.betPayout = 0;
      player.betNet = 0;
      player.betRank = 0;
    });
  }
}
