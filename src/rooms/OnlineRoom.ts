import { Client, CloseCode, ServerError } from "@colyseus/core";
import { LobbyRoom } from "./LobbyRoom";
import type { Player } from "./schema/LobbyState";
import { MAX_ROOM_PLAYERS } from "./connectedPlayers";
import { DEFAULT_TOTAL_ROUNDS } from "./matchLength";
import {
  OnlineAuthError,
  OnlineAuthErrorCode,
  verifyOnlineJoinAuth,
  type OnlineJoinAuth,
  type OnlineJoinAuthRequest,
} from "../online/onlineAuth";
import { registerSession, unregisterSession } from "../online/onlineSessionRegistry";
import {
  formatRequeueCooldownMessage,
  getCooldownRemainingMs,
  getCooldownUntil,
  recordIdleKick,
} from "../online/onlineIdleCooldown";
import {
  COUNTDOWN_CANCELLED_EVENT,
  COUNTDOWN_CANCEL_NEW_PLAYER,
  COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS,
  IDLE_KICK_EVENT,
  MIN_ONLINE_CONNECTED_PLAYERS,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_IDLE_KICK_MESSAGE,
  ONLINE_IDLE_KICK_REASON,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  countdownCancelNotReadyReason,
  onlineStartCountdownMs,
} from "../online/onlineConstants";

/** Random online matches always run 10 rounds. */
export const ONLINE_TOTAL_ROUNDS = DEFAULT_TOTAL_ROUNDS;
/** Online rooms start at 3 connected players. */
export { MIN_ONLINE_CONNECTED_PLAYERS };
export {
  COUNTDOWN_CANCELLED_EVENT,
  IDLE_KICK_EVENT,
  MAX_ONLINE_PLAYERS,
  ONLINE_FULL_ROOM_COUNTDOWN_MS,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_IDLE_KICK_MESSAGE,
  ONLINE_IDLE_KICK_REASON,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_START_COUNTDOWN_MS,
} from "../online/onlineConstants";
export const ONLINE_ROOM_NAME = "online";

type OnlineJoinAuthFn = (request: OnlineJoinAuthRequest) => Promise<OnlineJoinAuth>;

let onlineJoinAuth: OnlineJoinAuthFn = (request) => verifyOnlineJoinAuth(request);

/** Test hook. Pass null to restore `verifyOnlineJoinAuth`. */
export function setOnlineJoinAuthForTests(fn: OnlineJoinAuthFn | null): void {
  onlineJoinAuth = fn ?? ((request) => verifyOnlineJoinAuth(request));
}

/**
 * Random online matchmaking room. Reuses party game logic with online rules:
 * JWT `onAuth`, 3–12 players, fixed 10 rounds, no host powers, no room code.
 */
export class OnlineRoom extends LobbyRoom {
  maxClients = MAX_ROOM_PLAYERS;
  autoDispose = true;
  /** Session id → signed-in seat, kept through reconnect grace. */
  private onlineSeats = new Map<string, { userId: string; client: Client }>();
  /** True from lobby→chart until a cancelled start or a return to lobby. */
  private matchLocked = false;
  private startCountdownTimer: { clear(): void } | null = null;
  /** Bumped on every start or cancel so a stale timeout cannot begin the match. */
  private startCountdownGeneration = 0;
  /** Per-session ready-deadline timers. Room clock disposal also clears these. */
  private readyDeadlineTimers = new Map<string, { clear(): void }>();
  /** Bumped whenever a player's deadline is started or cleared. */
  private readyDeadlineGeneration = new Map<string, number>();

  protected get minConnectedPlayers(): number {
    return MIN_ONLINE_CONNECTED_PLAYERS;
  }

  protected isOnlineRoom(): boolean {
    return true;
  }

  async onAuth(_client: Client, options: any, context: any): Promise<OnlineJoinAuth> {
    try {
      const auth = await onlineJoinAuth({
        options,
        context,
        token: context?.token,
        headers: context?.headers,
        request: context?.req ?? context?.request,
      });
      this.rejectIfRequeueCooldown(auth.userId);
      return auth;
    } catch (error) {
      if (error instanceof OnlineAuthError) {
        throw new ServerError(error.status, formatOnlineAuthFailure(error));
      }
      throw error;
    }
  }

  async onCreate(options: any) {
    this.autoDispose = true;
    this.maxClients = MAX_ROOM_PLAYERS;
    const created = super.onCreate(options);
    this.state.totalRounds = ONLINE_TOTAL_ROUNDS;
    this.state.startsAt = 0;
    await created;
  }

  protected playerDisplayName(client: Client, _options: any): string {
    const auth = readOnlineAuth(client);
    return auth?.displayName || `Player ${this.state.players.size + 1}`;
  }

  /** Online rooms have no host. Nobody can change settings or use host tools. */
  protected isCurrentHost(_player: Player | undefined): boolean {
    return false;
  }

  onJoin(client: Client, options: any) {
    const auth = readOnlineAuth(client);
    if (!auth?.userId) {
      throw new ServerError(401, "AUTH_REQUIRED: Please sign in again");
    }
    if (this.state?.phase === "lobby" && this.isStartCountdownRunning()) {
      this.cancelStartCountdown(COUNTDOWN_CANCEL_NEW_PLAYER);
    }
    super.onJoin(client, options);
    this.onlineSeats.set(client.sessionId, { userId: auth.userId, client });
    registerSession(auth.userId, client, this.roomId);
    this.syncReadyDeadlineForSession(client.sessionId);
  }

  allowReconnection(previousClient: Client, seconds: number | "manual") {
    if (seconds !== "manual" && this.isReadyUpPhase()) {
      return super.allowReconnection(previousClient, ONLINE_READY_DISCONNECT_GRACE_SEC);
    }
    return super.allowReconnection(previousClient, seconds);
  }

  async onLeave(client: Client, code?: number) {
    this.pauseReadyDeadline(client.sessionId);
    const leaveCode = code === ONLINE_IDLE_KICK_CODE ? CloseCode.CONSENTED : code;
    try {
      await super.onLeave(client, leaveCode);
    } finally {
      const stillSeated = this.clients.some((entry) => entry.sessionId === client.sessionId);
      if (stillSeated) {
        this.syncReadyDeadlineForSession(client.sessionId);
      } else {
        this.clearReadyDeadline(client.sessionId);
        this.releaseOnlineSession(client);
      }
      this.keepMatchLock();
    }
  }

  onDispose() {
    this.clearStartCountdownTimer();
    this.clearAllReadyDeadlines();
    if (this.state) this.state.startsAt = 0;
    for (const seat of this.onlineSeats.values()) {
      unregisterSession(seat.userId, seat.client);
    }
    this.onlineSeats.clear();
    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    super.onDispose();
  }

  protected onPlayerReadyToggled(player: Player, isReady: boolean): void {
    if (this.state?.phase !== "lobby") {
      this.clearReadyDeadline(player.id);
      player.readyDeadlineAt = 0;
      return;
    }
    if (isReady) {
      this.clearReadyDeadline(player.id);
      player.readyDeadlineAt = 0;
      return;
    }
    if (this.isStartCountdownRunning()) {
      this.cancelStartCountdown(countdownCancelNotReadyReason(player.name));
      return;
    }
    this.resetNonReadyDeadlines();
  }

  protected evaluateOnlineReadyUp(): void {
    if (!this.state || this.state.phase !== "lobby" || this.matchLocked) {
      if (this.isStartCountdownRunning()) {
        this.cancelStartCountdown(COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS);
      } else {
        this.pauseAllReadyDeadlines();
      }
      return;
    }

    if (this.canBeginStartCountdown()) {
      if (!this.isStartCountdownRunning()) {
        this.beginStartCountdown();
      }
      return;
    }

    if (!this.isStartCountdownRunning()) return;

    // Join and un-ready cancel with their own reasons before this runs.
    // A leave that drops the room under 3, or any other lost start gate, lands here.
    this.cancelStartCountdown(COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS);
  }

  protected onMatchStarted(): void {
    this.clearStartCountdownTimer();
    this.pauseAllReadyDeadlines();
    if (this.state) this.state.startsAt = 0;
    this.matchLocked = true;
    this.persistLock();
  }

  protected onMatchStartCancelled(): void {
    this.clearStartCountdownTimer();
    if (this.state) this.state.startsAt = 0;
    this.matchLocked = false;
    this.persistUnlock();
    this.resetNonReadyDeadlines();
  }

  protected keepMatchLock(): void {
    if (!this.matchLocked) return;
    if (this.state?.phase === "lobby") return;
    this.persistLock();
  }

  /**
   * Cancel a start that has not reached gameplay. Unlocks the room so
   * `joinOrCreate("online")` can fill it again.
   */
  cancelMatchStart(): void {
    if (!this.matchLocked) return;
    const phase = this.state?.phase;
    if (phase === "playing" || phase === "resolution" || phase === "gameover") return;

    if (this.gameLoopInterval) {
      clearInterval(this.gameLoopInterval);
      this.gameLoopInterval = null;
    }
    this.activeGame = null;
    if (this.state && phase !== "lobby") {
      this.state.phase = "lobby";
      this.state.currentGameType = "";
      this.state.currentCategory = "";
      this.state.selectedPlayers.clear();
      this.state.wheelLanded = false;
      this.state.timer = 0;
      this.state.startsAt = 0;
      this.state.players.forEach((player) => {
        player.isReady = false;
      });
    }
    this.onMatchStartCancelled();
  }

  private rejectIfRequeueCooldown(userId: string): void {
    const remainingMs = getCooldownRemainingMs(userId);
    if (remainingMs <= 0) return;
    const cooldownUntil = getCooldownUntil(userId) ?? Date.now() + remainingMs;
    throw new OnlineAuthError(
      OnlineAuthErrorCode.REQUEUE_COOLDOWN,
      formatRequeueCooldownMessage(remainingMs),
      429,
      { remainingMs, cooldownUntil },
    );
  }

  private canBeginStartCountdown(): boolean {
    const snapshot = this.connectedReadySnapshot();
    return snapshot.connectedCount >= MIN_ONLINE_CONNECTED_PLAYERS && snapshot.allReady;
  }

  private connectedReadySnapshot(): { connectedCount: number; allReady: boolean } {
    let connectedCount = 0;
    let allReady = true;
    this.state.players.forEach((player) => {
      if (!player.isConnected) return;
      connectedCount += 1;
      if (!player.isReady || player.pendingDiscard) allReady = false;
    });
    if (connectedCount === 0) allReady = false;
    return { connectedCount, allReady };
  }

  private isStartCountdownRunning(): boolean {
    return this.startCountdownTimer !== null || (this.state?.startsAt ?? 0) > 0;
  }

  private isReadyUpPhase(): boolean {
    return this.state?.phase === "lobby" && !this.matchLocked;
  }

  private beginStartCountdown(): void {
    const { connectedCount } = this.connectedReadySnapshot();
    const durationMs = onlineStartCountdownMs(connectedCount);
    this.clearStartCountdownTimer();
    this.pauseAllReadyDeadlines();
    // Colyseus `broadcastPatch()` ticks the clock again. Drop cleared ready
    // timers now so that nested tick cannot reshuffle the delayed list.
    this.flushInactiveClockTimers();
    const generation = ++this.startCountdownGeneration;
    this.state.startsAt = Date.now() + durationMs;
    this.startCountdownTimer = this.clock.setTimeout(() => {
      if (generation !== this.startCountdownGeneration) return;
      this.completeStartCountdown();
    }, durationMs);
  }

  private completeStartCountdown(): void {
    this.startCountdownTimer = null;
    if (this.state) this.state.startsAt = 0;
    if (!this.state || this.state.phase !== "lobby" || this.matchLocked) return;
    if (!this.canBeginStartCountdown()) return;
    void this.lock().catch(() => undefined);
    this.beginMatchFromLobby();
  }

  private cancelStartCountdown(reason: string): void {
    if (!this.isStartCountdownRunning()) return;
    this.clearStartCountdownTimer();
    this.startCountdownGeneration += 1;
    if (this.state) this.state.startsAt = 0;
    this.broadcast(COUNTDOWN_CANCELLED_EVENT, { reason });
    this.resetNonReadyDeadlines();
  }

  private clearStartCountdownTimer(): void {
    if (!this.startCountdownTimer) return;
    this.startCountdownTimer.clear();
    this.startCountdownTimer = null;
  }

  private shouldRunReadyDeadlines(): boolean {
    return Boolean(
      this.state
      && this.state.phase === "lobby"
      && !this.matchLocked
      && !this.isStartCountdownRunning(),
    );
  }

  private syncReadyDeadlineForSession(sessionId: string): void {
    const player = this.state?.players.get(sessionId);
    if (!player) {
      this.clearReadyDeadline(sessionId);
      return;
    }
    if (!this.shouldRunReadyDeadlines() || !player.isConnected || player.isReady) {
      this.clearReadyDeadline(sessionId);
      player.readyDeadlineAt = 0;
      return;
    }
    this.startReadyDeadline(player);
  }

  private resetNonReadyDeadlines(): void {
    if (!this.state) return;
    if (!this.shouldRunReadyDeadlines()) {
      this.pauseAllReadyDeadlines();
      return;
    }
    this.state.players.forEach((player) => {
      if (player.isConnected && !player.isReady) {
        this.startReadyDeadline(player);
        return;
      }
      this.clearReadyDeadline(player.id);
      player.readyDeadlineAt = 0;
    });
  }

  private startReadyDeadline(player: Player): void {
    this.clearReadyDeadline(player.id);
    const generation = (this.readyDeadlineGeneration.get(player.id) ?? 0) + 1;
    this.readyDeadlineGeneration.set(player.id, generation);
    player.readyDeadlineAt = Date.now() + ONLINE_READY_DEADLINE_MS;
    const timer = this.clock.setTimeout(() => {
      if (this.readyDeadlineGeneration.get(player.id) !== generation) return;
      this.readyDeadlineTimers.delete(player.id);
      this.kickIdlePlayer(player.id);
    }, ONLINE_READY_DEADLINE_MS);
    this.readyDeadlineTimers.set(player.id, timer);
  }

  private pauseReadyDeadline(sessionId: string): void {
    this.clearReadyDeadline(sessionId);
    const player = this.state?.players.get(sessionId);
    if (player) player.readyDeadlineAt = 0;
  }

  private pauseAllReadyDeadlines(): void {
    if (!this.state) {
      this.clearAllReadyDeadlines();
      return;
    }
    this.state.players.forEach((player) => {
      this.clearReadyDeadline(player.id);
      player.readyDeadlineAt = 0;
    });
    this.clearAllReadyDeadlines();
  }

  private clearReadyDeadline(sessionId: string): void {
    const timer = this.readyDeadlineTimers.get(sessionId);
    if (timer) {
      timer.clear();
      this.readyDeadlineTimers.delete(sessionId);
    }
    this.readyDeadlineGeneration.set(sessionId, (this.readyDeadlineGeneration.get(sessionId) ?? 0) + 1);
  }

  private clearAllReadyDeadlines(): void {
    for (const timer of this.readyDeadlineTimers.values()) {
      timer.clear();
    }
    this.readyDeadlineTimers.clear();
    this.readyDeadlineGeneration.clear();
  }

  private flushInactiveClockTimers(): void {
    this.clock.tick();
  }

  private kickIdlePlayer(sessionId: string): void {
    const player = this.state?.players.get(sessionId);
    if (!player || !player.isConnected || player.isReady) return;
    if (!this.shouldRunReadyDeadlines()) return;

    const seat = this.onlineSeats.get(sessionId);
    const client = seat?.client ?? this.clients.find((entry) => entry.sessionId === sessionId);
    if (!client) return;

    const userId = player.userId || seat?.userId;
    const cooldown = userId
      ? recordIdleKick(userId)
      : { cooldownUntil: null, remainingMs: 0 };

    this.clearReadyDeadline(sessionId);
    player.readyDeadlineAt = 0;

    try {
      client.send(IDLE_KICK_EVENT, {
        reason: ONLINE_IDLE_KICK_REASON,
        message: ONLINE_IDLE_KICK_MESSAGE,
        cooldownUntil: cooldown.cooldownUntil,
        remainingMs: cooldown.remainingMs,
      });
    } catch {
      // The socket may already be gone; still close with the idle code.
    }
    try {
      client.leave(ONLINE_IDLE_KICK_CODE, ONLINE_IDLE_KICK_REASON);
    } catch {
      // Ignore disconnect errors. onLeave still recomputes ready-up.
    }
  }

  private persistLock(): void {
    void this.lock().catch(() => undefined);
  }

  private persistUnlock(): void {
    void this.unlock().catch(() => undefined);
  }

  private releaseOnlineSession(client: Client): void {
    const seat = this.onlineSeats.get(client.sessionId);
    const userId = seat?.userId ?? readOnlineAuth(client)?.userId;
    if (!userId) return;
    unregisterSession(userId, seat?.client ?? client);
    this.onlineSeats.delete(client.sessionId);
  }
}

function readOnlineAuth(client: Client): OnlineJoinAuth | undefined {
  const auth = (client as Client & { auth?: OnlineJoinAuth }).auth;
  if (!auth || typeof auth.userId !== "string" || typeof auth.displayName !== "string") {
    return undefined;
  }
  return auth;
}

function formatOnlineAuthFailure(error: OnlineAuthError): string {
  if (error.code === OnlineAuthErrorCode.REQUEUE_COOLDOWN) {
    const remainingMs = error.remainingMs ?? 0;
    const cooldownUntil = error.cooldownUntil ?? 0;
    return `${error.code}: ${error.message} remainingMs=${remainingMs} cooldownUntil=${cooldownUntil}`;
  }
  return `${error.code}: ${error.message}`;
}
