import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import {
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
  setOnlineJoinAuthForTests,
} from "../src/rooms/OnlineRoom";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import {
  RECORD_ONLINE_MATCH_RPC,
  recordOnlineMatchResult,
  resetMatchResultsForTests,
  setOnlineMatchResultRecorderForTests,
  type OnlineMatchResult,
} from "../src/online/matchResults";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  sent: Array<{ type: string; payload: unknown }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
}

function onlineClient(id: string, name: string): FakeClient {
  return {
    sessionId: id,
    auth: { userId: `user-${id}`, displayName: name },
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave() {},
    enqueueRaw() {},
  };
}

function bootOnlineRoom(): OnlineRoom {
  const room = new OnlineRoom();
  room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
  void room.onCreate({});
  return room;
}

function addOnlinePlayer(room: OnlineRoom, id: string, name: string): FakeClient {
  const fake = onlineClient(id, name);
  room.onJoin(fake as unknown as Client, { name: "Ignored Spoof" });
  if (!room.clients.some((entry) => entry.sessionId === id)) {
    room.clients.push(fake as unknown as OnlineRoom["clients"][number]);
  }
  return fake;
}

function emit(room: OnlineRoom | LobbyRoom, type: string, client: FakeClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, client, message);
}

function ready(room: OnlineRoom | LobbyRoom, client: FakeClient, isReady = true): void {
  emit(room, "ready", client, { isReady });
}

function advanceClock(room: OnlineRoom, ms: number): void {
  const clock = room.clock as unknown as { now: () => number; currentTime: number; tick: () => void };
  const target = clock.currentTime + ms;
  clock.now = () => target;
  clock.tick();
}

function seatOnlinePlayers(room: OnlineRoom, count: number): FakeClient[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `p${index + 1}`;
    return addOnlinePlayer(room, id, `Player ${index + 1}`);
  });
}

function startOnlineMatch(room: OnlineRoom, clients: FakeClient[]): void {
  for (const client of clients) ready(room, client);
  advanceClock(room, ONLINE_START_COUNTDOWN_MS);
  assert.equal(room.state.phase, "chart");
}

async function leavePlayer(room: OnlineRoom, client: FakeClient, code = 4000): Promise<void> {
  const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
  if (index >= 0) room.clients.splice(index, 1);
  await room.onLeave(client as unknown as Client, code);
}

function finishOnlineMatch(
  room: OnlineRoom,
  clients: FakeClient[],
  scores: Record<string, number>,
  winnerSessionId?: string,
): void {
  for (const [sessionId, score] of Object.entries(scores)) {
    const player = room.state.players.get(sessionId);
    if (player) player.score = score;
  }
  room.state.roundCount = room.state.totalRounds - 1;
  room.state.lastWinners.clear();
  if (winnerSessionId) room.state.lastWinners.push(winnerSessionId);
  room.startResolutionPhase();
  room.state.phase = "resolution";
  room.state.selectedPlayers.clear();
  for (const client of clients) {
    const player = room.state.players.get(client.sessionId);
    if (player?.isConnected) room.state.selectedPlayers.push(client.sessionId);
  }
  for (const id of room.state.selectedPlayers.toArray()) {
    const client = clients.find((entry) => entry.sessionId === id);
    assert.ok(client, `selected player ${id} has a client`);
    ready(room, client);
    if (room.state.phase === "gameover") return;
  }
  assert.equal(room.state.phase, "gameover");
}

async function flushRecorder(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function sampleResult(overrides: Partial<OnlineMatchResult> = {}): OnlineMatchResult {
  return {
    matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    roomId: "online-room-1",
    startedAt: "2026-12-20T03:00:00.000Z",
    endedAt: "2026-12-20T03:12:00.000Z",
    roundsPlayed: 10,
    endedEarly: false,
    players: [
      { userId: "11111111-1111-4111-8111-111111111111", placement: 1, score: 12, roundsWon: 4, leftEarly: false },
      { userId: "22222222-2222-4222-8222-222222222222", placement: 2, score: 8, roundsWon: 3, leftEarly: false },
      { userId: "33333333-3333-4333-8333-333333333333", placement: 3, score: 4, roundsWon: 1, leftEarly: false },
    ],
    ...overrides,
  };
}

describe("online match result recorder", () => {
  afterEach(() => {
    resetMatchResultsForTests();
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("no-ops with a warning when Supabase env vars are absent", async () => {
    const warnings: string[] = [];
    let fetches = 0;
    await recordOnlineMatchResult(sampleResult(), {
      env: {},
      fetchImpl: (async () => {
        fetches += 1;
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      logger: {
        warn(message) {
          warnings.push(message);
        },
        error() {},
      },
    });
    assert.equal(fetches, 0);
    assert.equal(warnings.some((message) => message.includes("SUPABASE_URL")), true);
  });

  it("retries a transient RPC failure and then succeeds", async () => {
    const delays: number[] = [];
    let attempts = 0;
    await recordOnlineMatchResult(sampleResult(), {
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
      },
      maxAttempts: 3,
      baseDelayMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchImpl: (async (input, init) => {
        attempts += 1;
        assert.equal(String(input), `https://example.supabase.co/rest/v1/rpc/${RECORD_ONLINE_MATCH_RPC}`);
        assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer service-role-key");
        if (attempts === 1) return new Response("temporary", { status: 503 });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      logger: { warn() {}, error() {} },
    });
    assert.equal(attempts, 2);
    assert.deepEqual(delays, [10]);
  });

  it("logs and never throws when every RPC attempt fails", async () => {
    const errors: string[] = [];
    await assert.doesNotReject(() => recordOnlineMatchResult(sampleResult(), {
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
      },
      maxAttempts: 3,
      baseDelayMs: 0,
      sleep: async () => undefined,
      fetchImpl: (async () => new Response("nope", { status: 500 })) as typeof fetch,
      logger: {
        warn() {},
        error(message) {
          errors.push(String(message));
        },
      },
    }));
    assert.equal(errors.some((message) => message.includes("after retries")), true);
    assert.equal(errors.filter((message) => message.includes("record attempt")).length, 3);
  });

  it("does not double-send when the same matchId is recorded twice", async () => {
    let attempts = 0;
    const deps = {
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
      },
      fetchImpl: (async () => {
        attempts += 1;
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      logger: { warn() {}, error() {} },
    };
    const result = sampleResult();
    await recordOnlineMatchResult(result, deps);
    await recordOnlineMatchResult(result, deps);
    assert.equal(attempts, 1);
  });
});

describe("OnlineRoom saves match results", () => {
  afterEach(() => {
    resetMatchResultsForTests();
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("records a normal online match once with placements, scores, and leftEarly flags", async () => {
    const recorded: OnlineMatchResult[] = [];
    setOnlineMatchResultRecorderForTests(async (result) => {
      recorded.push(result);
    });

    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 3);
    startOnlineMatch(room, clients);
    finishOnlineMatch(room, clients, { p1: 12, p2: 8, p3: 4 }, "p1");
    await flushRecorder();

    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.endedEarly, false);
    assert.equal(room.state.podium.length > 0, true);
    assert.equal(recorded.length, 1);
    const payload = recorded[0];
    assert.match(payload.matchId, /^[0-9a-f-]{36}$/i);
    assert.equal(payload.endedEarly, false);
    assert.equal(payload.roundsPlayed, 10);
    assert.equal(payload.roomId, room.roomId);
    assert.ok(payload.startedAt);
    assert.ok(payload.endedAt);

    const byUser = new Map(payload.players.map((player) => [player.userId, player]));
    assert.deepEqual(byUser.get("user-p1"), {
      userId: "user-p1",
      placement: 1,
      score: 12,
      roundsWon: 1,
      leftEarly: false,
    });
    assert.deepEqual(byUser.get("user-p2"), {
      userId: "user-p2",
      placement: 2,
      score: 8,
      roundsWon: 0,
      leftEarly: false,
    });
    assert.deepEqual(byUser.get("user-p3"), {
      userId: "user-p3",
      placement: 3,
      score: 4,
      roundsWon: 0,
      leftEarly: false,
    });
  });

  it("passes endedEarly: true when the match ends with fewer than 3 players", async () => {
    const recorded: OnlineMatchResult[] = [];
    setOnlineMatchResultRecorderForTests(async (result) => {
      recorded.push(result);
    });

    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 3);
    startOnlineMatch(room, clients);
    room.state.players.get("p1")!.score = 9;
    room.state.players.get("p2")!.score = 6;
    room.state.players.get("p3")!.score = 3;
    await leavePlayer(room, clients[2], 4000);
    await flushRecorder();

    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.endedEarly, true);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].endedEarly, true);
    const leaver = recorded[0].players.find((player) => player.userId === "user-p3");
    assert.equal(leaver?.leftEarly, true);
    const winner = recorded[0].players.find((player) => player.placement === 1 && !player.leftEarly);
    assert.ok(winner);
  });

  it("records a player who left mid-match with leftEarly: true", async () => {
    const recorded: OnlineMatchResult[] = [];
    setOnlineMatchResultRecorderForTests(async (result) => {
      recorded.push(result);
    });

    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 4);
    startOnlineMatch(room, clients);
    room.state.players.get("p4")!.score = 2;
    await leavePlayer(room, clients[3], 4000);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.endedEarly, false);

    const remaining = clients.slice(0, 3);
    finishOnlineMatch(room, remaining, { p1: 11, p2: 7, p3: 5 }, "p1");
    await flushRecorder();

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].endedEarly, false);
    const leaver = recorded[0].players.find((player) => player.userId === "user-p4");
    assert.equal(leaver?.leftEarly, true);
    assert.equal(leaver?.score, 2);
    assert.equal(recorded[0].players.filter((player) => player.leftEarly).length, 1);
    assert.equal(recorded[0].players.find((player) => player.userId === "user-p1")?.leftEarly, false);
  });

  it("does not crash the room when recording fails on every retry", async () => {
    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 3);
    startOnlineMatch(room, clients);

    const originalFetch = global.fetch;
    const originalUrl = process.env.SUPABASE_URL;
    const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    global.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
    try {
      finishOnlineMatch(room, clients, { p1: 10, p2: 6, p3: 2 }, "p1");
      await flushRecorder();
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.podium.length > 0, true);
    } finally {
      global.fetch = originalFetch;
      if (originalUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = originalUrl;
      if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
    }
  });
});

describe("party LobbyRoom does not save online match results", () => {
  afterEach(() => {
    resetMatchResultsForTests();
  });

  it("finishes a party match without calling the online recorder", async () => {
    const recorded: OnlineMatchResult[] = [];
    setOnlineMatchResultRecorderForTests(async (result) => {
      recorded.push(result);
    });

    const room = new LobbyRoom();
    room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    room.onCreate({});
    const clients: FakeClient[] = ["ada", "bea"].map((id) => {
      const fake: FakeClient = {
        sessionId: id,
        sent: [],
        send(type, payload) {
          this.sent.push({ type, payload });
        },
        leave() {},
        enqueueRaw() {},
      };
      room.onJoin(fake as unknown as Client, { name: id });
      if (!room.clients.some((entry) => entry.sessionId === id)) {
        room.clients.push(fake as unknown as LobbyRoom["clients"][number]);
      }
      return fake;
    });

    for (const client of clients) ready(room, client);
    assert.equal(room.state.phase, "chart");
    room.state.players.get("ada")!.score = 8;
    room.state.players.get("bea")!.score = 3;
    room.state.phase = "resolution";
    room.state.roundCount = room.state.totalRounds;
    room.state.selectedPlayers.clear();
    for (const client of clients) {
      room.state.selectedPlayers.push(client.sessionId);
      ready(room, client);
      if (room.state.phase === "gameover") break;
    }

    await flushRecorder();
    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.podium.length > 0, true);
    assert.equal(recorded.length, 0);
  });
});
