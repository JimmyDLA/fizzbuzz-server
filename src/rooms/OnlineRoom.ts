import { Client, ServerError } from "@colyseus/core";
import { LobbyRoom } from "./LobbyRoom";
import type { Player } from "./schema/LobbyState";
import { MAX_ROOM_PLAYERS } from "./connectedPlayers";
import { DEFAULT_TOTAL_ROUNDS } from "./matchLength";
import {
  OnlineAuthError,
  verifyOnlineJoinAuth,
  type OnlineJoinAuth,
  type OnlineJoinAuthRequest,
} from "../online/onlineAuth";
import { registerSession, unregisterSession } from "../online/onlineSessionRegistry";

/** Random online matches always run 10 rounds. */
export const ONLINE_TOTAL_ROUNDS = DEFAULT_TOTAL_ROUNDS;
/** Online rooms start at 3 connected players. */
export const MIN_ONLINE_CONNECTED_PLAYERS = 3;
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

  protected get minConnectedPlayers(): number {
    return MIN_ONLINE_CONNECTED_PLAYERS;
  }

  protected get isOnlineRoom(): boolean {
    return true;
  }

  async onAuth(_client: Client, options: any, context: any): Promise<OnlineJoinAuth> {
    try {
      return await onlineJoinAuth({
        options,
        context,
        token: context?.token,
        headers: context?.headers,
        request: context?.req ?? context?.request,
      });
    } catch (error) {
      if (error instanceof OnlineAuthError) {
        throw new ServerError(error.status, `${error.code}: ${error.message}`);
      }
      throw error;
    }
  }

  async onCreate(options: any) {
    this.autoDispose = true;
    this.maxClients = MAX_ROOM_PLAYERS;
    await super.onCreate(options);
    this.state.totalRounds = ONLINE_TOTAL_ROUNDS;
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
    super.onJoin(client, options);
    this.onlineSeats.set(client.sessionId, { userId: auth.userId, client });
    registerSession(auth.userId, client, this.roomId);
  }

  async onLeave(client: Client, code?: number) {
    try {
      await super.onLeave(client, code);
    } finally {
      const stillSeated = this.clients.some((entry) => entry.sessionId === client.sessionId);
      if (!stillSeated) this.releaseOnlineSession(client);
      this.keepMatchLock();
    }
  }

  onDispose() {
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

  protected onMatchStarted(): void {
    this.matchLocked = true;
    this.persistLock();
  }

  protected onMatchStartCancelled(): void {
    this.matchLocked = false;
    this.persistUnlock();
  }

  protected keepMatchLock(): void {
    if (!this.matchLocked) return;
    if (this.state?.phase === "lobby") return;
    this.persistLock();
  }

  /**
   * Cancel a start that has not reached gameplay. Unlocks the room so
   * `joinOrCreate("online")` can fill it again. ON-11 can call this if a
   * ready-up countdown is aborted.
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
      this.state.players.forEach((player) => {
        player.isReady = false;
      });
    }
    this.onMatchStartCancelled();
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
