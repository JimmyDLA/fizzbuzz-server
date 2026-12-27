import { matchMaker } from "@colyseus/core";
import { ONLINE_ROOM_NAME } from "../rooms/OnlineRoom";

/** How long a computed presence snapshot is reused. */
export const ONLINE_PRESENCE_CACHE_TTL_MS = 10_000;

/** Cache-Control value matching the in-memory TTL. */
export const ONLINE_PRESENCE_CACHE_CONTROL = "public, max-age=10";

export interface OnlinePresenceSnapshot {
  onlinePlayers: number;
  waitingInLobby: number;
  activeRooms: number;
  cachedAt: string;
}

export interface OnlineRoomListingLike {
  name?: string;
  clients?: number;
  locked?: boolean;
  metadata?: unknown;
}

export type OnlineRoomQuery = () => Promise<readonly OnlineRoomListingLike[]>;

export type MatchMakerQuery = (
  conditions?: { name?: string },
) => Promise<readonly OnlineRoomListingLike[]>;

export interface OnlinePresenceCacheOptions {
  ttlMs?: number;
  now?: () => number;
  queryRooms?: OnlineRoomQuery;
  logError?: (message: string, error: unknown) => void;
}

export type OnlinePresenceResult =
  | { ok: true; snapshot: OnlinePresenceSnapshot; stale: boolean }
  | { ok: false };

/**
 * Live `"online"` room listings. Party `lobby` / `practice_room` rooms are
 * excluded by the matchmaker name filter.
 */
export async function queryOnlineRoomListings(
  query: MatchMakerQuery = (conditions) => matchMaker.query(conditions ?? {}),
): Promise<OnlineRoomListingLike[]> {
  return [...await query({ name: ONLINE_ROOM_NAME })];
}

/**
 * Sum `"online"` listings into the public presence snapshot.
 * Unlocked rooms are waiting in the ready-up lobby. OnlineRoom locks when a
 * match starts, so locked rooms count toward `onlinePlayers` only.
 */
export function aggregateOnlinePresence(
  listings: readonly OnlineRoomListingLike[],
  cachedAt: string,
): OnlinePresenceSnapshot {
  let onlinePlayers = 0;
  let waitingInLobby = 0;
  let activeRooms = 0;

  for (const listing of listings) {
    if (listing.name !== undefined && listing.name !== ONLINE_ROOM_NAME) continue;
    const clients = Math.max(0, Number(listing.clients) || 0);
    onlinePlayers += clients;
    activeRooms += 1;
    if (isWaitingOnlineRoom(listing)) waitingInLobby += clients;
  }

  return { onlinePlayers, waitingInLobby, activeRooms, cachedAt };
}

/**
 * Waiting rooms are unlocked. OnlineRoom calls `lock()` in `onMatchStarted`
 * and `unlock()` if that start is cancelled. It does not publish waiting
 * metadata, so `locked` is the listing signal.
 */
export function isWaitingOnlineRoom(listing: OnlineRoomListingLike): boolean {
  const waiting = readWaitingMetadata(listing.metadata);
  if (waiting !== undefined) return waiting;
  return listing.locked !== true;
}

function readWaitingMetadata(metadata: unknown): boolean | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const waiting = (metadata as { waiting?: unknown }).waiting;
  return typeof waiting === "boolean" ? waiting : undefined;
}

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error);
}

/**
 * In-memory presence cache. Concurrent misses share one in-flight query.
 * A failed refresh returns the last good snapshot when one exists.
 */
export class OnlinePresenceCache {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly queryRooms: OnlineRoomQuery;
  private readonly logError: (message: string, error: unknown) => void;
  private snapshot: OnlinePresenceSnapshot | null = null;
  private cachedAtMs = 0;
  private inflight: Promise<OnlinePresenceSnapshot> | null = null;

  constructor(options: OnlinePresenceCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? ONLINE_PRESENCE_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.queryRooms = options.queryRooms ?? queryOnlineRoomListings;
    this.logError = options.logError ?? defaultLogError;
  }

  /** Drop the cached snapshot. Tests use this between cases. */
  reset(): void {
    this.snapshot = null;
    this.cachedAtMs = 0;
    this.inflight = null;
  }

  async get(): Promise<OnlinePresenceResult> {
    const fresh = this.readFresh();
    if (fresh) return { ok: true, snapshot: fresh, stale: false };

    try {
      const snapshot = await this.refresh();
      return { ok: true, snapshot, stale: false };
    } catch (error) {
      this.logError("[online-presence] matchMaker.query failed", error);
      if (this.snapshot) {
        return { ok: true, snapshot: this.snapshot, stale: true };
      }
      return { ok: false };
    }
  }

  private readFresh(): OnlinePresenceSnapshot | null {
    if (!this.snapshot) return null;
    if (this.now() - this.cachedAtMs >= this.ttlMs) return null;
    return this.snapshot;
  }

  private refresh(): Promise<OnlinePresenceSnapshot> {
    if (this.inflight) return this.inflight;

    const pending = this.computeSnapshot()
      .then((snapshot) => {
        this.snapshot = snapshot;
        this.cachedAtMs = this.now();
        return snapshot;
      })
      .finally(() => {
        if (this.inflight === pending) this.inflight = null;
      });

    this.inflight = pending;
    return pending;
  }

  private async computeSnapshot(): Promise<OnlinePresenceSnapshot> {
    const listings = await this.queryRooms();
    const cachedAt = new Date(this.now()).toISOString();
    return aggregateOnlinePresence(listings, cachedAt);
  }
}

export function createOnlinePresenceCache(
  options: OnlinePresenceCacheOptions = {},
): OnlinePresenceCache {
  return new OnlinePresenceCache(options);
}
