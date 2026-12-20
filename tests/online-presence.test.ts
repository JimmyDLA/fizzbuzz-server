import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import { createHttpApp } from "../src/httpApp";
import {
  ONLINE_PRESENCE_CACHE_CONTROL,
  ONLINE_PRESENCE_CACHE_TTL_MS,
  OnlinePresenceCache,
  aggregateOnlinePresence,
  createOnlinePresenceCache,
  queryOnlineRoomListings,
  type OnlinePresenceSnapshot,
  type OnlineRoomListingLike,
} from "../src/online/onlinePresence";
import { ONLINE_ROOM_NAME } from "../src/rooms/OnlineRoom";

async function withServer(
  app: ReturnType<typeof createHttpApp>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeServer(server);
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function getPresence(base: string): Promise<{
  status: number;
  cacheControl: string | null;
  body: Record<string, unknown>;
}> {
  const response = await fetch(`${base}/api/online/presence`);
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body: (await response.json()) as Record<string, unknown>,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("aggregateOnlinePresence", () => {
  it("counts only online rooms and excludes party rooms", () => {
    const snapshot = aggregateOnlinePresence(
      [
        { name: "online", clients: 4, locked: false },
        { name: "lobby", clients: 8, locked: false },
        { name: "practice_room", clients: 2, locked: false },
        { name: "online", clients: 3, locked: true },
      ],
      "2026-12-20T03:30:00.000Z",
    );
    assert.deepEqual(snapshot, {
      onlinePlayers: 7,
      waitingInLobby: 4,
      activeRooms: 2,
      cachedAt: "2026-12-20T03:30:00.000Z",
    });
  });

  it("counts unlocked rooms as waiting and locked rooms as in-match", () => {
    const snapshot = aggregateOnlinePresence(
      [
        { name: "online", clients: 2, locked: false },
        { name: "online", clients: 5, locked: true },
        { name: "online", clients: 1 },
      ],
      "2026-12-20T03:30:00.000Z",
    );
    assert.equal(snapshot.onlinePlayers, 8);
    assert.equal(snapshot.waitingInLobby, 3);
    assert.equal(snapshot.activeRooms, 3);
  });

  it("prefers waiting metadata when a listing publishes it", () => {
    const snapshot = aggregateOnlinePresence(
      [
        { name: "online", clients: 12, locked: true, metadata: { waiting: true } },
        { name: "online", clients: 4, locked: false, metadata: { waiting: false } },
      ],
      "2026-12-20T03:30:00.000Z",
    );
    assert.equal(snapshot.onlinePlayers, 16);
    assert.equal(snapshot.waitingInLobby, 12);
    assert.equal(snapshot.activeRooms, 2);
  });

  it("returns zeros when no online rooms exist", () => {
    assert.deepEqual(aggregateOnlinePresence([], "2026-12-20T03:30:00.000Z"), {
      onlinePlayers: 0,
      waitingInLobby: 0,
      activeRooms: 0,
      cachedAt: "2026-12-20T03:30:00.000Z",
    });
    assert.deepEqual(
      aggregateOnlinePresence(
        [{ name: "lobby", clients: 6, locked: false }],
        "2026-12-20T03:30:00.000Z",
      ),
      {
        onlinePlayers: 0,
        waitingInLobby: 0,
        activeRooms: 0,
        cachedAt: "2026-12-20T03:30:00.000Z",
      },
    );
  });
});

describe("queryOnlineRoomListings", () => {
  it("asks matchMaker for online rooms only", async () => {
    const calls: unknown[] = [];
    const listings = await queryOnlineRoomListings(async (conditions) => {
      calls.push(conditions);
      return [
        { name: "online", clients: 2, locked: false },
        { name: "lobby", clients: 9, locked: false },
      ];
    });
    assert.deepEqual(calls, [{ name: ONLINE_ROOM_NAME }]);
    assert.equal(listings.length, 2);
  });
});

describe("OnlinePresenceCache", () => {
  it("queries only online rooms and caches the snapshot for the TTL", async () => {
    let now = 1_000_000;
    let queries = 0;
    const cache = createOnlinePresenceCache({
      now: () => now,
      queryRooms: async () => {
        queries += 1;
        return [{ name: "online", clients: queries, locked: false }];
      },
    });

    const first = await cache.get();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.snapshot.onlinePlayers, 1);
    assert.equal(first.snapshot.waitingInLobby, 1);
    assert.equal(first.snapshot.activeRooms, 1);
    assert.equal(first.snapshot.cachedAt, new Date(now).toISOString());
    assert.equal(queries, 1);

    now += ONLINE_PRESENCE_CACHE_TTL_MS - 1;
    const cached = await cache.get();
    assert.equal(cached.ok, true);
    if (!cached.ok) return;
    assert.deepEqual(cached.snapshot, first.snapshot);
    assert.equal(queries, 1);

    now += 1;
    const refreshed = await cache.get();
    assert.equal(refreshed.ok, true);
    if (!refreshed.ok) return;
    assert.equal(refreshed.snapshot.onlinePlayers, 2);
    assert.equal(refreshed.snapshot.cachedAt, new Date(now).toISOString());
    assert.equal(queries, 2);
  });

  it("deduplicates concurrent refreshes on a cache miss", async () => {
    let queries = 0;
    const gate = deferred<OnlineRoomListingLike[]>();
    const cache = new OnlinePresenceCache({
      queryRooms: async () => {
        queries += 1;
        return gate.promise;
      },
    });

    const first = cache.get();
    const second = cache.get();
    const third = cache.get();
    assert.equal(queries, 1);

    gate.resolve([{ name: "online", clients: 4, locked: false }]);
    const results = await Promise.all([first, second, third]);
    for (const result of results) {
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.snapshot.onlinePlayers, 4);
      assert.equal(result.snapshot.waitingInLobby, 4);
    }
    assert.equal(queries, 1);
  });

  it("returns zeros when the online query is empty", async () => {
    const cache = createOnlinePresenceCache({
      now: () => Date.parse("2026-12-20T03:30:00.000Z"),
      queryRooms: async () => [],
    });
    const result = await cache.get();
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.snapshot, {
      onlinePlayers: 0,
      waitingInLobby: 0,
      activeRooms: 0,
      cachedAt: "2026-12-20T03:30:00.000Z",
    });
  });

  it("returns unavailable when matchMaker.query fails and no cache exists", async () => {
    const errors: unknown[] = [];
    const cache = createOnlinePresenceCache({
      queryRooms: async () => {
        throw new Error("driver down");
      },
      logError: (_message, error) => {
        errors.push(error);
      },
    });
    const result = await cache.get();
    assert.deepEqual(result, { ok: false });
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as Error).message, "driver down");
  });

  it("returns the stale snapshot when a refresh fails after a successful query", async () => {
    let now = 5_000;
    let queries = 0;
    const cache = createOnlinePresenceCache({
      ttlMs: 10_000,
      now: () => now,
      queryRooms: async () => {
        queries += 1;
        if (queries > 1) throw new Error("query failed");
        return [{ name: "online", clients: 6, locked: true }];
      },
      logError: () => undefined,
    });

    const first = await cache.get();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.stale, false);
    assert.equal(first.snapshot.onlinePlayers, 6);
    assert.equal(first.snapshot.waitingInLobby, 0);

    now += 10_000;
    const stale = await cache.get();
    assert.equal(stale.ok, true);
    if (!stale.ok) return;
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.snapshot, first.snapshot);
    assert.equal(queries, 2);
  });
});

describe("GET /api/online/presence", () => {
  it("returns the public snapshot with Cache-Control and no auth", async () => {
    const snapshot: OnlinePresenceSnapshot = {
      onlinePlayers: 9,
      waitingInLobby: 4,
      activeRooms: 3,
      cachedAt: "2026-12-20T03:30:00.000Z",
    };
    const app = createHttpApp({
      getOnlinePresence: async () => snapshot,
    });
    await withServer(app, async (base) => {
      const result = await getPresence(base);
      assert.equal(result.status, 200);
      assert.equal(result.cacheControl, ONLINE_PRESENCE_CACHE_CONTROL);
      assert.deepEqual(result.body, snapshot);
    });
  });

  it("returns zeros when the provider reports an empty online pool", async () => {
    await withServer(createHttpApp(), async (base) => {
      const result = await getPresence(base);
      assert.equal(result.status, 200);
      assert.equal(result.cacheControl, ONLINE_PRESENCE_CACHE_CONTROL);
      assert.equal(result.body.onlinePlayers, 0);
      assert.equal(result.body.waitingInLobby, 0);
      assert.equal(result.body.activeRooms, 0);
      assert.equal(typeof result.body.cachedAt, "string");
      assert.equal(Number.isNaN(Date.parse(String(result.body.cachedAt))), false);
    });
  });

  it("returns 503 when presence cannot be computed and no cache is available", async () => {
    const app = createHttpApp({
      getOnlinePresence: async () => ({ ok: false }),
    });
    await withServer(app, async (base) => {
      const result = await getPresence(base);
      assert.equal(result.status, 503);
      assert.equal(result.cacheControl, ONLINE_PRESENCE_CACHE_CONTROL);
      assert.deepEqual(result.body, {
        error: "PRESENCE_UNAVAILABLE",
        message: "Online presence is temporarily unavailable",
      });
    });
  });

  it("returns 503 when the provider throws", async () => {
    const app = createHttpApp({
      getOnlinePresence: async () => {
        throw new Error("boom");
      },
    });
    await withServer(app, async (base) => {
      const result = await getPresence(base);
      assert.equal(result.status, 503);
      assert.equal(result.body.error, "PRESENCE_UNAVAILABLE");
    });
  });

  it("serves a live cache wired to an injected online-room query", async () => {
    let queries = 0;
    const cache = createOnlinePresenceCache({
      queryRooms: async () => {
        queries += 1;
        return [
          { name: "online", clients: 3, locked: false },
          { name: "online", clients: 5, locked: true },
          { name: "lobby", clients: 10, locked: false },
        ];
      },
    });
    const app = createHttpApp({
      getOnlinePresence: () => cache.get(),
    });
    await withServer(app, async (base) => {
      const first = await getPresence(base);
      const second = await getPresence(base);
      assert.equal(first.status, 200);
      assert.equal(first.body.onlinePlayers, 8);
      assert.equal(first.body.waitingInLobby, 3);
      assert.equal(first.body.activeRooms, 2);
      assert.deepEqual(second.body, first.body);
      assert.equal(queries, 1);
    });
  });
});
