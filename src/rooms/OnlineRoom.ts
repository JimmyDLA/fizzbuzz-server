import { Client, CloseCode, ServerError } from "@colyseus/core";
import { LobbyRoom } from "./LobbyRoom";
import type { Player } from "./schema/LobbyState";
import { MAX_ROOM_PLAYERS, countConnectedPlayers } from "./connectedPlayers";
import { DEFAULT_TOTAL_ROUNDS } from "./matchLength";
import {
  applyFairTurnRound,
  pickFairContestants,
  type FairTurnRecord,
} from "../online/fairTurns";
import {
  OnlineAuthError,
  OnlineAuthErrorCode,
  verifyOnlineJoinAuth,
  type OnlineJoinAuth,
  type OnlineJoinAuthRequest,
} from "../online/onlineAuth";
import {
  getRegisteredSession,
  registerSession,
  unregisterSession,
  SESSION_REPLACED_CLOSE_CODE,
} from "../online/onlineSessionRegistry";
import {
  logOnlineEvent,
  type OnlineKickReason,
  type OnlineLeaveReason,
} from "../online/onlineLogger";
import {
  formatRequeueCooldownMessage,
  getCooldownRemainingMs,
  getCooldownUntil,
  recordIdleKick,
} from "../online/onlineIdleCooldown";
import {
  formatReportCooldownMessage,
  getReportCooldownSnapshot,
} from "../online/reportCooldown";
import {
  AFK_KICK_EVENT,
  COUNTDOWN_CANCELLED_EVENT,
  COUNTDOWN_CANCEL_NEW_PLAYER,
  COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS,
  IDLE_KICK_EVENT,
  MIN_ONLINE_CONNECTED_PLAYERS,
  ONLINE_AFK_AUTO_READY_STRIKE_LIMIT,
  ONLINE_AFK_KICK_CODE,
  ONLINE_AFK_KICK_MESSAGE,
  ONLINE_AFK_KICK_REASON,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_IDLE_KICK_MESSAGE,
  ONLINE_IDLE_KICK_REASON,
  ONLINE_IN_MATCH_RECONNECT_GRACE_SEC,
  ONLINE_MIN_IN_MATCH_PLAYERS,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_READY_GATE_AUTO_READY_MS,
  countdownCancelNotReadyReason,
} from "../online/onlineConstants";
import {
  onlineReadyDeadlineMs,
  onlineReadyGateAutoReadyMs,
  onlineStartCountdownMs,
} from "../online/onlineTiming";
import {
  enqueueOnlineMatchResult,
  type OnlineMatchPlayerResult,
  type OnlineMatchResult,
} from "../online/matchResults";
import { buildStandings } from "./matchLength";
import { throttleJoinFromAuth } from "../security/joinThrottle";
import type { IpSource } from "../security/clientIp";

/** Random online matches always run 10 rounds. */
export const ONLINE_TOTAL_ROUNDS = DEFAULT_TOTAL_ROUNDS;
/** Online rooms start at 3 connected players. */
export { MIN_ONLINE_CONNECTED_PLAYERS };
export {
  AFK_KICK_EVENT,
  COUNTDOWN_CANCELLED_EVENT,
  IDLE_KICK_EVENT,
  MAX_ONLINE_PLAYERS,
  ONLINE_AFK_AUTO_READY_STRIKE_LIMIT,
  ONLINE_AFK_KICK_CODE,
  ONLINE_AFK_KICK_MESSAGE,
  ONLINE_AFK_KICK_REASON,
  ONLINE_FULL_ROOM_COUNTDOWN_MS,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_IDLE_KICK_MESSAGE,
  ONLINE_IDLE_KICK_REASON,
  ONLINE_IN_MATCH_RECONNECT_GRACE_SEC,
  ONLINE_MIN_IN_MATCH_PLAYERS,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_READY_GATE_AUTO_READY_MS,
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
  /** In-match Ready to Spin / Ready to Play auto-ready timer. */
  private readyGateTimer: { clear(): void } | null = null;
  /** Bumped whenever the in-match ready-gate timer is started or cleared. */
  private readyGateGeneration = 0;
  /** Phase key for the ready gate that currently owns the 15s timer. */
  private readyGateKey = "";
  /** Consecutive auto-ready strikes keyed by verified userId. */
  private afkAutoReadyStrikes = new Map<string, number>();
  /** Fair-turn sit-out history keyed by verified userId. */
  private fairTurnRecords = new Map<string, FairTurnRecord>();
  /** UUID for the match currently in progress. Empty in the waiting lobby. */
  private matchId = "";
  /** ISO timestamp when the current match left the waiting lobby. */
  private matchStartedAt = "";
  /** Everyone who started this match, including players who later left. */
  private matchRoster = new Map<string, OnlineMatchRosterEntry>();
  /** Match ids already handed to the recorder, so a second podium cannot double-send. */
  private recordedMatchIds = new Set<string>();
  /** Match ids that already emitted an `end` lifecycle log. */
  private loggedEndMatchIds = new Set<string>();
  /** Waiting-lobby clock used for `start.waitMs`. Reset when the room returns to lobby. */
  private lobbyWaitStartedAtMs = Date.now();
  /** Session ids the server is kicking, so the following leave can use reason `kicked`. */
  private pendingKickReasons = new Map<string, OnlineKickReason>();

  protected get minConnectedPlayers(): number {
    return MIN_ONLINE_CONNECTED_PLAYERS;
  }

  protected isOnlineRoom(): boolean {
    return true;
  }

  protected reconnectGraceSeconds(): number {
    if (this.isReadyUpPhase()) return ONLINE_READY_DISCONNECT_GRACE_SEC;
    if (this.isInMatchPhase()) return ONLINE_IN_MATCH_RECONNECT_GRACE_SEC;
    return super.reconnectGraceSeconds();
  }

  async onAuth(_client: Client, options: any, context: any): Promise<OnlineJoinAuth> {
    try {
      throttleJoinFromAuth({ context: context as IpSource });
      const auth = await onlineJoinAuth({
        options,
        context,
        token: context?.token,
        headers: context?.headers,
        request: context?.req ?? context?.request,
      });
      throttleJoinFromAuth({ accountId: auth.userId });
      this.rejectIfRequeueCooldown(auth.userId);
      this.rejectIfReportCooldown(auth.userId);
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
    this.lobbyWaitStartedAtMs = Date.now();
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
    const replacingExistingSeat = this.hasOnlineUserSeat(auth.userId, client.sessionId);
    if (
      !replacingExistingSeat
      && this.state?.phase === "lobby"
      && this.isStartCountdownRunning()
    ) {
      this.cancelStartCountdown(COUNTDOWN_CANCEL_NEW_PLAYER);
    }
    super.onJoin(client, options);
    this.dropStaleOnlineSeats(auth.userId, client.sessionId);
    const previous = getRegisteredSession(auth.userId);
    if (previous && previous.client !== client) {
      this.logKick(previous.roomId || this.roomId, auth.userId, "session_replaced");
    }
    this.onlineSeats.set(client.sessionId, { userId: auth.userId, client });
    registerSession(auth.userId, client, this.roomId);
    this.syncReadyDeadlineForSession(client.sessionId);
    if (!replacingExistingSeat) {
      logOnlineEvent({
        event: "join",
        roomId: this.roomId,
        userId: auth.userId,
      });
    }
  }

  allowReconnection(previousClient: Client, seconds: number | "manual") {
    if (seconds === "manual") {
      return super.allowReconnection(previousClient, seconds);
    }
    return super.allowReconnection(previousClient, this.reconnectGraceSeconds());
  }

  async onLeave(client: Client, code?: number) {
    this.pauseReadyDeadline(client.sessionId);
    const userId = this.onlineUserIdForClient(client);
    const pendingKick = this.pendingKickReasons.get(client.sessionId);
    const leaveCode = code === ONLINE_IDLE_KICK_CODE
      || code === ONLINE_AFK_KICK_CODE
      || code === SESSION_REPLACED_CLOSE_CODE
      ? CloseCode.CONSENTED
      : code;
    // Consented leaves delete the seat only after onSeatConnectionChanged.
    // An early end can fill the podium in that gap, so mark leftEarly first.
    // A replaced session whose seat already moved to a new sessionId is gone.
    if (leaveCode === CloseCode.CONSENTED) {
      const leaving = this.state?.players.get(client.sessionId);
      if (leaving) this.markPlayerLeftEarly(leaving);
    }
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
      this.logLeaveIfDeparted(client, userId, code, pendingKick);
      this.pendingKickReasons.delete(client.sessionId);
      this.keepMatchLock();
    }
  }

  /** Snapshot of online timers still armed. Used by soak tests after dispose. */
  inspectTimerLeaks(): string[] {
    const leaks: string[] = [];
    if (this.startCountdownTimer) leaks.push("startCountdownTimer");
    if (this.readyDeadlineTimers.size > 0) leaks.push("readyDeadlineTimers");
    if (this.readyGateTimer) leaks.push("readyGateTimer");
    if (this.gameLoopInterval) leaks.push("gameLoopInterval");
    const delayed = (this.clock as unknown as { delayed?: unknown[] }).delayed;
    if (Array.isArray(delayed) && delayed.length > 0) leaks.push(`clock:${delayed.length}`);
    return leaks;
  }

  /** Signed-in user ids currently holding a seat, including reconnect grace. */
  listOnlineUserIds(): string[] {
    return [...new Set([...this.onlineSeats.values()].map((seat) => seat.userId))];
  }

  /**
   * Drop a signed-in player immediately so account deletion does not wait
   * for reconnect grace. Returns true when a matching seat was found.
   */
  kickOnlineUserForAccountDeletion(userId: string): boolean {
    const trimmed = userId.trim();
    if (!trimmed) return false;
    let kicked = false;
    for (const [sessionId, seat] of this.onlineSeats.entries()) {
      if (seat.userId !== trimmed) continue;
      this.pendingKickReasons.set(sessionId, "account_deleted");
      this.logKick(this.roomId, seat.userId, "account_deleted");
      try {
        seat.client.leave(CloseCode.CONSENTED);
      } catch {
        // The socket may already be gone; still treat the seat as kicked.
      }
      kicked = true;
    }
    return kicked;
  }

  onDispose() {
    this.clearStartCountdownTimer();
    this.clearAllReadyDeadlines();
    this.clearReadyGateTimer();
    if (this.state) this.state.startsAt = 0;
    for (const seat of this.onlineSeats.values()) {
      unregisterSession(seat.userId, seat.client);
    }
    this.onlineSeats.clear();
    this.pendingKickReasons.clear();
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
      if (isReady && this.isInMatchReadyGate()) {
        this.resetAfkStrike(player);
      }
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
    this.beginOnlineMatchTracking();
    this.logMatchStart();
    this.persistLock();
    this.syncInMatchReadyGate();
  }

  protected onMatchStartCancelled(): void {
    this.clearStartCountdownTimer();
    this.clearReadyGateTimer();
    this.afkAutoReadyStrikes.clear();
    this.fairTurnRecords.clear();
    this.clearOnlineMatchTracking();
    if (this.state) this.state.startsAt = 0;
    this.matchLocked = false;
    this.lobbyWaitStartedAtMs = Date.now();
    this.persistUnlock();
    this.resetNonReadyDeadlines();
  }

  protected onPlayerRemoved(_sessionId: string, player: Player): void {
    this.markPlayerLeftEarly(player);
  }

  private markPlayerLeftEarly(player: Player): void {
    if (!this.matchLocked || this.matchIsOver) return;
    const userId = player.userId?.trim();
    if (!userId) return;
    const entry = this.matchRoster.get(userId);
    if (!entry) return;
    entry.leftEarly = true;
    entry.score = player.score;
    entry.name = player.name;
  }

  startResolutionPhase() {
    super.startResolutionPhase();
    this.recordOnlineRoundWins();
  }

  protected endMatch(): void {
    super.endMatch();
    this.saveOnlineMatchResult();
    this.logMatchEnd();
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

  checkAllReady() {
    super.checkAllReady();
    this.evaluateEarlyMatchEnd();
    this.syncInMatchReadyGate();
  }

  protected pickWheelContestants(contestantIds: string[], requiredPlayers: number): string[] {
    if (requiredPlayers >= contestantIds.length) return [...contestantIds];
    const keyed = contestantIds.map((sessionId) => {
      const key = this.fairTurnKey(sessionId);
      const record = this.fairTurnRecords.get(key);
      return {
        sessionId,
        id: key,
        sitOutStreak: record?.sitOutStreak ?? 0,
        lastPlayedRound: record?.lastPlayedRound ?? 0,
      };
    });
    const pickedKeys = new Set(pickFairContestants(keyed, requiredPlayers));
    return keyed.filter((player) => pickedKeys.has(player.id)).map((player) => player.sessionId);
  }

  protected onWheelContestantsChosen(): void {
    this.recordFairTurns();
    this.syncInMatchReadyGate();
  }

  protected onSeatConnectionChanged(): void {
    this.evaluateEarlyMatchEnd();
    this.syncInMatchReadyGate();
  }

  private beginOnlineMatchTracking(): void {
    this.matchId = crypto.randomUUID();
    this.matchStartedAt = new Date().toISOString();
    this.matchRoster.clear();
    if (!this.state) return;
    this.state.players.forEach((player) => {
      const userId = player.userId?.trim();
      if (!userId) return;
      this.matchRoster.set(userId, {
        userId,
        name: player.name,
        score: player.score,
        roundsWon: 0,
        leftEarly: false,
      });
    });
  }

  private clearOnlineMatchTracking(): void {
    this.matchId = "";
    this.matchStartedAt = "";
    this.matchRoster.clear();
  }

  private recordOnlineRoundWins(): void {
    if (!this.state || !this.matchId) return;
    this.state.players.forEach((player) => {
      const userId = player.userId?.trim();
      if (!userId) return;
      const entry = this.matchRoster.get(userId);
      if (entry) entry.score = player.score;
    });
    const winners = new Set(this.state.lastWinners.toArray());
    for (const sessionId of winners) {
      const player = this.state.players.get(sessionId);
      const userId = player?.userId?.trim();
      if (!userId) continue;
      const entry = this.matchRoster.get(userId);
      if (entry && !entry.leftEarly) entry.roundsWon += 1;
    }
  }

  private saveOnlineMatchResult(): void {
    if (!this.state || !this.matchId) return;
    if (this.recordedMatchIds.has(this.matchId)) return;
    const payload = this.buildOnlineMatchResult();
    if (!payload) return;
    this.recordedMatchIds.add(this.matchId);
    enqueueOnlineMatchResult(payload);
  }

  private buildOnlineMatchResult(): OnlineMatchResult | null {
    if (!this.state || !this.matchId) return null;

    this.state.players.forEach((player) => {
      const userId = player.userId?.trim();
      if (!userId) return;
      const entry = this.matchRoster.get(userId) ?? {
        userId,
        name: player.name,
        score: player.score,
        roundsWon: 0,
        leftEarly: false,
      };
      entry.name = player.name;
      entry.score = player.score;
      this.matchRoster.set(userId, entry);
    });

    const remaining = [...this.matchRoster.values()].filter((entry) => !entry.leftEarly);
    const leavers = [...this.matchRoster.values()].filter((entry) => entry.leftEarly);
    const remainingPlaces = new Map<string, number>();
    for (const row of buildStandings(remaining.map((entry) => ({
      id: entry.userId,
      name: entry.name,
      score: entry.score,
    })))) {
      remainingPlaces.set(row.sessionId, row.place);
    }
    const leaverPlaces = new Map<string, number>();
    const leaverOffset = remaining.length;
    for (const row of buildStandings(leavers.map((entry) => ({
      id: entry.userId,
      name: entry.name,
      score: entry.score,
    })))) {
      leaverPlaces.set(row.sessionId, leaverOffset + row.place);
    }

    const players: OnlineMatchPlayerResult[] = [...this.matchRoster.values()].map((entry) => ({
      userId: entry.userId,
      placement: entry.leftEarly
        ? (leaverPlaces.get(entry.userId) ?? leaverOffset + 1)
        : (remainingPlaces.get(entry.userId) ?? remaining.length),
      score: entry.score,
      roundsWon: entry.roundsWon,
      leftEarly: entry.leftEarly,
    }));

    if (players.length === 0) return null;

    return {
      matchId: this.matchId,
      roomId: this.roomId,
      startedAt: this.matchStartedAt || new Date().toISOString(),
      endedAt: new Date().toISOString(),
      roundsPlayed: this.state.roundCount,
      endedEarly: this.state.endedEarly === true,
      players,
    };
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

  private rejectIfReportCooldown(userId: string): void {
    const snapshot = getReportCooldownSnapshot(userId);
    if (snapshot.remainingMs <= 0 || snapshot.cooldownUntil == null) return;
    throw new OnlineAuthError(
      OnlineAuthErrorCode.REPORT_COOLDOWN,
      formatReportCooldownMessage(snapshot.remainingMs),
      429,
      {
        remainingMs: snapshot.remainingMs,
        cooldownUntil: snapshot.cooldownUntil,
        retryAfterSec: snapshot.retryAfterSec,
      },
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
    const deadlineMs = onlineReadyDeadlineMs();
    player.readyDeadlineAt = Date.now() + deadlineMs;
    const timer = this.clock.setTimeout(() => {
      if (this.readyDeadlineGeneration.get(player.id) !== generation) return;
      this.readyDeadlineTimers.delete(player.id);
      this.kickIdlePlayer(player.id);
    }, deadlineMs);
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
    this.pendingKickReasons.set(sessionId, "idle");
    this.logKick(this.roomId, userId ?? null, "idle");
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

  /** True when this userId already occupies a different session in this room. */
  private hasOnlineUserSeat(userId: string, sessionId: string): boolean {
    if (this.state) {
      let found = false;
      this.state.players.forEach((player, seatedId) => {
        if (seatedId !== sessionId && player.userId === userId) found = true;
      });
      if (found) return true;
    }
    for (const [seatedId, seat] of this.onlineSeats) {
      if (seatedId !== sessionId && seat.userId === userId) return true;
    }
    return false;
  }

  /** Drop leftover session bookkeeping after a newer join took this userId. */
  private dropStaleOnlineSeats(userId: string, keepSessionId: string): void {
    for (const [sessionId, seat] of [...this.onlineSeats.entries()]) {
      if (sessionId === keepSessionId || seat.userId !== userId) continue;
      this.clearReadyDeadline(sessionId);
      this.onlineSeats.delete(sessionId);
    }
  }

  private isInMatchPhase(): boolean {
    const phase = this.state?.phase;
    return phase === "chart"
      || phase === "wheel"
      || phase === "countdown"
      || phase === "playing"
      || phase === "resolution";
  }

  private isInMatchReadyGate(): boolean {
    const phase = this.state?.phase;
    return phase === "chart" || phase === "wheel";
  }

  private fairTurnKey(sessionId: string): string {
    const player = this.state?.players.get(sessionId);
    return player?.userId || this.onlineSeats.get(sessionId)?.userId || sessionId;
  }

  private recordFairTurns(): void {
    if (!this.state) return;
    const connected: string[] = [];
    const selected = new Set<string>();
    this.state.players.forEach((player, sessionId) => {
      if (!player.isConnected) return;
      const key = player.userId || sessionId;
      connected.push(key);
      if (this.state.selectedPlayers.includes(sessionId)) selected.add(key);
    });
    applyFairTurnRound(this.fairTurnRecords, connected, selected, this.state.roundCount + 1);
  }

  private resetAfkStrike(player: Player): void {
    const key = player.userId || player.id;
    this.afkAutoReadyStrikes.set(key, 0);
  }

  private evaluateEarlyMatchEnd(): void {
    if (!this.state || this.matchIsOver) return;
    if (!this.isInMatchPhase()) return;
    if (countConnectedPlayers(this.state.players) >= ONLINE_MIN_IN_MATCH_PLAYERS) return;
    this.endOnlineMatchEarly();
  }

  private endOnlineMatchEarly(): void {
    if (!this.state || this.matchIsOver) return;
    this.clearReadyGateTimer();
    this.prepareEarlyMatchEnd();
    this.state.endedEarly = true;
    this.endMatch();
  }

  private syncInMatchReadyGate(): void {
    if (!this.state || this.matchIsOver || !this.isInMatchReadyGate()) {
      this.clearReadyGateTimer();
      return;
    }
    if (this.readyGateIsSatisfied() || this.hasPendingAfkRemoval()) {
      this.clearReadyGateTimer();
      return;
    }
    const key = this.currentReadyGateKey();
    if (this.readyGateTimer && this.readyGateKey === key) return;
    this.startReadyGateTimer(key);
  }

  private currentReadyGateKey(): string {
    const selected = this.state?.selectedPlayers.toArray().join(",") ?? "";
    return `${this.state?.phase ?? ""}:${this.state?.roundCount ?? 0}:${selected}`;
  }

  private hasPendingAfkRemoval(): boolean {
    if (!this.state) return false;
    let pending = false;
    this.state.players.forEach((player, sessionId) => {
      if (!player.isConnected || player.isReady) return;
      const key = player.userId || sessionId;
      if ((this.afkAutoReadyStrikes.get(key) ?? 0) >= ONLINE_AFK_AUTO_READY_STRIKE_LIMIT) {
        pending = true;
      }
    });
    return pending;
  }

  private readyGateIsSatisfied(): boolean {
    if (!this.state) return true;
    if (this.state.phase === "wheel") {
      const required = this.state.selectedPlayers.toArray();
      let connectedSelected = 0;
      for (const id of required) {
        const player = this.state.players.get(id);
        if (!player?.isConnected) continue;
        connectedSelected += 1;
        if (!player.isReady) return false;
      }
      return connectedSelected > 0;
    }
    let connected = 0;
    let allReady = true;
    this.state.players.forEach((player) => {
      if (!player.isConnected) return;
      connected += 1;
      if (!player.isReady) allReady = false;
    });
    return connected > 0 && allReady;
  }

  private startReadyGateTimer(key: string): void {
    this.clearReadyGateTimer();
    this.readyGateKey = key;
    const generation = ++this.readyGateGeneration;
    this.readyGateTimer = this.clock.setTimeout(() => {
      if (generation !== this.readyGateGeneration) return;
      this.readyGateTimer = null;
      this.autoReadyInMatchGate();
    }, onlineReadyGateAutoReadyMs());
  }

  private clearReadyGateTimer(): void {
    if (this.readyGateTimer) {
      this.readyGateTimer.clear();
      this.readyGateTimer = null;
    }
    this.readyGateKey = "";
    this.readyGateGeneration += 1;
  }

  private autoReadyInMatchGate(): void {
    if (!this.state || this.matchIsOver || !this.isInMatchReadyGate()) return;

    const kickIds: string[] = [];
    this.state.players.forEach((player, sessionId) => {
      if (!player.isConnected || player.isReady) return;
      const key = player.userId || sessionId;
      const strikes = (this.afkAutoReadyStrikes.get(key) ?? 0) + 1;
      this.afkAutoReadyStrikes.set(key, strikes);
      if (strikes >= ONLINE_AFK_AUTO_READY_STRIKE_LIMIT) {
        kickIds.push(sessionId);
        return;
      }
      player.isReady = true;
    });

    for (const sessionId of kickIds) {
      this.kickAfkPlayer(sessionId);
    }

    this.checkAllReady();
  }

  private kickAfkPlayer(sessionId: string): void {
    const player = this.state?.players.get(sessionId);
    if (!player || !player.isConnected) return;
    const seat = this.onlineSeats.get(sessionId);
    const client = seat?.client ?? this.clients.find((entry) => entry.sessionId === sessionId);
    if (!client) return;

    try {
      client.send(AFK_KICK_EVENT, {
        reason: ONLINE_AFK_KICK_REASON,
        message: ONLINE_AFK_KICK_MESSAGE,
      });
    } catch {
      // The socket may already be gone; still close with the AFK code.
    }
    const userId = player.userId || seat?.userId || null;
    this.pendingKickReasons.set(sessionId, "afk");
    this.logKick(this.roomId, userId, "afk");
    try {
      client.leave(ONLINE_AFK_KICK_CODE, ONLINE_AFK_KICK_REASON);
    } catch {
      // Ignore disconnect errors. onLeave still recomputes the match.
    }
  }

  private onlineUserIdForClient(client: Client): string | null {
    const seat = this.onlineSeats.get(client.sessionId);
    if (seat?.userId) return seat.userId;
    const player = this.state?.players.get(client.sessionId);
    const fromPlayer = player?.userId?.trim();
    if (fromPlayer) return fromPlayer;
    return readOnlineAuth(client)?.userId ?? null;
  }

  private logKick(roomId: string, userId: string | null, reason: OnlineKickReason): void {
    logOnlineEvent({
      event: "kick",
      roomId,
      userId,
      reason,
    });
  }

  private logLeaveIfDeparted(
    client: Client,
    userId: string | null,
    code: number | undefined,
    pendingKick: OnlineKickReason | undefined,
  ): void {
    const player = this.state?.players.get(client.sessionId);
    if (player?.isConnected) return;

    const reason = this.leaveReason(code, pendingKick, Boolean(player));
    logOnlineEvent({
      event: "leave",
      roomId: this.roomId,
      userId,
      reason,
    });
  }

  private leaveReason(
    code: number | undefined,
    pendingKick: OnlineKickReason | undefined,
    seatStillHeld: boolean,
  ): OnlineLeaveReason {
    if (
      pendingKick
      || code === ONLINE_IDLE_KICK_CODE
      || code === ONLINE_AFK_KICK_CODE
      || code === SESSION_REPLACED_CLOSE_CODE
    ) {
      return "kicked";
    }
    if (code === CloseCode.CONSENTED) return "voluntary";
    if (seatStillHeld) return "disconnect";
    return "timeout";
  }

  private logMatchStart(): void {
    const lobbySize = this.matchRoster.size > 0
      ? this.matchRoster.size
      : (this.state ? countConnectedPlayers(this.state.players) : 0);
    logOnlineEvent({
      event: "start",
      roomId: this.roomId,
      userId: null,
      lobbySize,
      waitMs: Math.max(0, Date.now() - this.lobbyWaitStartedAtMs),
      matchId: this.matchId || null,
      playerCount: lobbySize,
    });
  }

  private logMatchEnd(): void {
    if (!this.state) return;
    const matchId = this.matchId;
    if (matchId && this.loggedEndMatchIds.has(matchId)) return;
    if (matchId) this.loggedEndMatchIds.add(matchId);

    const endedEarly = this.state.endedEarly === true;
    const playerCount = this.matchRoster.size;
    logOnlineEvent({
      event: "end",
      roomId: this.roomId,
      userId: null,
      outcome: endedEarly ? "endedEarly" : "completed",
      endedEarly,
      matchId: matchId || null,
      roundsPlayed: this.state.roundCount,
      playerCount,
      lobbySize: playerCount,
    });
  }
}

interface OnlineMatchRosterEntry {
  userId: string;
  name: string;
  score: number;
  roundsWon: number;
  leftEarly: boolean;
}

function readOnlineAuth(client: Client): OnlineJoinAuth | undefined {
  const auth = (client as Client & { auth?: OnlineJoinAuth }).auth;
  if (!auth || typeof auth.userId !== "string" || typeof auth.displayName !== "string") {
    return undefined;
  }
  return auth;
}

function formatOnlineAuthFailure(error: OnlineAuthError): string {
  if (
    error.code === OnlineAuthErrorCode.REQUEUE_COOLDOWN
    || error.code === OnlineAuthErrorCode.REPORT_COOLDOWN
  ) {
    const remainingMs = error.remainingMs ?? 0;
    const cooldownUntil = error.cooldownUntil ?? 0;
    const retryAfterSec = error.retryAfterSec ?? Math.max(0, Math.ceil(remainingMs / 1000));
    return `${error.code}: ${error.message} remainingMs=${remainingMs} cooldownUntil=${cooldownUntil} retryAfterSec=${retryAfterSec}`;
  }
  return `${error.code}: ${error.message}`;
}
