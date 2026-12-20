import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import {
  ONLINE_AFK_AUTO_READY_STRIKE_LIMIT,
  ONLINE_AFK_KICK_CODE,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_GATE_AUTO_READY_MS,
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
  setOnlineJoinAuthForTests,
} from "../src/rooms/OnlineRoom";
import { clearOnlineSessionRegistry, registerSession } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import {
  resetOnlineLoggerForTests,
  setOnlineLogSinkForTests,
  type OnlineLogLine,
} from "../src/online/onlineLogger";
import { createHttpApp } from "../src/httpApp";
import { createMemoryModerationStore, resetModerationStoreForTests } from "../src/online/moderationStore";
import { resetReportCooldownForTests } from "../src/online/reportCooldown";
import { resetReportRateLimitForTests } from "../src/online/reportRateLimit";
import { setOnlineMatchResultRecorderForTests, resetMatchResultsForTests } from "../src/online/matchResults";

const REPORTER = "11111111-1111-4111-8111-111111111111";
const TARGET = "44444444-4444-4444-8444-444444444444";
const MATCH_ID = "55555555-5555-4555-8555-555555555555";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  reconnectionToken?: string;
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; reason?: string }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
}

afterEach(() => {
  resetOnlineLoggerForTests();
  clearOnlineSessionRegistry();
  resetOnlineIdleCooldownForTests();
  resetModerationStoreForTests();
  resetReportCooldownForTests();
  resetReportRateLimitForTests();
  resetMatchResultsForTests();
  setOnlineJoinAuthForTests(null);
});

function captureLogs(): OnlineLogLine[] {
  const events: OnlineLogLine[] = [];
  setOnlineLogSinkForTests((line) => {
    events.push(JSON.parse(line) as OnlineLogLine);
  });
  return events;
}

function onlineClient(id: string, name: string): FakeClient {
  return {
    sessionId: id,
    auth: { userId: `user-${id}`, displayName: name },
    sent: [],
    left: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave(code, data) {
      this.left.push({ code, reason: data });
    },
    enqueueRaw() {},
  };
}

function bootOnlineRoom(roomId = "online-metrics-room"): OnlineRoom {
  const room = new OnlineRoom();
  room.roomId = roomId;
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

function ready(room: OnlineRoom, client: FakeClient, isReady = true): void {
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

function expireGrace(room: OnlineRoom, sessionId: string): void {
  const internal = room as unknown as {
    _reconnections?: Record<string, [string, { reject: (value: boolean) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  };
  const pending = internal._reconnections ?? {};
  const timers = internal._reservedSeatTimeouts ?? {};
  const timer = timers[sessionId];
  const match = Object.values(pending).find((entry) => entry[0] === sessionId);
  assert.ok(match, "grace reservation was not armed");
  match[1].reject(false);
  if (timer) clearTimeout(timer);
}

function finishOnlineMatch(room: OnlineRoom, clients: FakeClient[]): void {
  room.state.roundCount = room.state.totalRounds - 1;
  room.state.lastWinners.clear();
  room.state.lastWinners.push(clients[0]!.sessionId);
  room.startResolutionPhase();
  room.state.phase = "resolution";
  room.state.selectedPlayers.clear();
  for (const client of clients) {
    const player = room.state.players.get(client.sessionId);
    if (player?.isConnected) room.state.selectedPlayers.push(client.sessionId);
  }
  for (const id of room.state.selectedPlayers.toArray()) {
    const client = clients.find((entry) => entry.sessionId === id);
    assert.ok(client);
    ready(room, client);
    if (room.state.phase === "gameover") return;
  }
  assert.equal(room.state.phase, "gameover");
}

function eventsOf(logs: OnlineLogLine[], event: OnlineLogLine["event"]): OnlineLogLine[] {
  return logs.filter((entry) => entry.event === event);
}

function assertLifecycleKeys(entry: OnlineLogLine): void {
  assert.equal(typeof entry.ts, "string");
  assert.equal(Number.isNaN(Date.parse(entry.ts)), false);
  assert.equal("roomId" in entry, true);
  assert.equal("userId" in entry, true);
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes("@"), false);
  assert.equal(serialized.toLowerCase().includes("password"), false);
  assert.equal(serialized.includes("Ignored Spoof"), false);
}

describe("online room lifecycle logs", () => {
  it("logs join, voluntary leave, start waitMs, and completed end", async () => {
    const logs = captureLogs();
    setOnlineMatchResultRecorderForTests(async () => undefined);

    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 3);
    assert.equal(eventsOf(logs, "join").length, 3);
    for (const join of eventsOf(logs, "join")) {
      assertLifecycleKeys(join);
      assert.equal(join.roomId, "online-metrics-room");
      assert.equal(typeof join.userId, "string");
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    startOnlineMatch(room, clients);

    const starts = eventsOf(logs, "start");
    assert.equal(starts.length, 1);
    assertLifecycleKeys(starts[0]!);
    assert.equal(starts[0]?.roomId, "online-metrics-room");
    assert.equal(starts[0]?.userId, null);
    assert.equal(starts[0]?.lobbySize, 3);
    assert.equal(typeof starts[0]?.waitMs, "number");
    assert.ok((starts[0]?.waitMs ?? 0) >= 20);

    finishOnlineMatch(room, clients);
    const ends = eventsOf(logs, "end");
    assert.equal(ends.length, 1);
    assertLifecycleKeys(ends[0]!);
    assert.equal(ends[0]?.userId, null);
    assert.equal(ends[0]?.outcome, "completed");
    assert.equal(ends[0]?.endedEarly, false);
    assert.equal(ends[0]?.playerCount, 3);

    await leavePlayer(room, clients[0]!, 4000);
    const leaves = eventsOf(logs, "leave");
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]?.reason, "voluntary");
    assert.equal(leaves[0]?.userId, "user-p1");
  });

  it("logs endedEarly when the match stops with fewer than 3 players", async () => {
    const logs = captureLogs();
    setOnlineMatchResultRecorderForTests(async () => undefined);

    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 3);
    startOnlineMatch(room, clients);
    await leavePlayer(room, clients[2]!, 4000);

    assert.equal(room.state.endedEarly, true);
    const ends = eventsOf(logs, "end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0]?.outcome, "endedEarly");
    assert.equal(ends[0]?.endedEarly, true);
    const leaves = eventsOf(logs, "leave");
    assert.equal(leaves[0]?.reason, "voluntary");
    assert.equal(leaves[0]?.userId, "user-p3");
  });

  it("logs a ready-timeout kick and a kicked leave", async () => {
    const logs = captureLogs();
    const room = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
      addOnlinePlayer(room, "p4", "Dee"),
    ];
    ready(room, seated[0]!);
    ready(room, seated[1]!);
    ready(room, seated[2]!);

    advanceClock(room, ONLINE_READY_DEADLINE_MS);
    const kicks = eventsOf(logs, "kick");
    assert.equal(kicks.length, 1);
    assert.equal(kicks[0]?.reason, "idle");
    assert.equal(kicks[0]?.userId, "user-p4");
    assert.equal(kicks[0]?.roomId, "online-metrics-room");

    await leavePlayer(room, seated[3]!, ONLINE_IDLE_KICK_CODE);
    const leaves = eventsOf(logs, "leave");
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]?.reason, "kicked");
    assert.equal(leaves[0]?.userId, "user-p4");
  });

  it("logs an AFK kick with reason afk", async () => {
    const logs = captureLogs();
    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 4);
    startOnlineMatch(room, clients);
    const afk = clients[3]!;

    const reopenChart = () => {
      if (room.gameLoopInterval) {
        clearInterval(room.gameLoopInterval);
        room.gameLoopInterval = null;
      }
      room.state.phase = "chart";
      room.state.selectedPlayers.clear();
      room.state.players.forEach((player) => {
        player.isReady = false;
      });
      room.checkAllReady();
    };

    for (let strike = 1; strike <= ONLINE_AFK_AUTO_READY_STRIKE_LIMIT; strike++) {
      ready(room, clients[0]!);
      ready(room, clients[1]!);
      ready(room, clients[2]!);
      advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
      if (strike < ONLINE_AFK_AUTO_READY_STRIKE_LIMIT) reopenChart();
    }

    const kicks = eventsOf(logs, "kick");
    assert.equal(kicks.some((entry) => entry.reason === "afk" && entry.userId === "user-p4"), true);

    await leavePlayer(room, afk, ONLINE_AFK_KICK_CODE);
    assert.equal(eventsOf(logs, "leave").some((entry) => entry.reason === "kicked" && entry.userId === "user-p4"), true);
  });

  it("logs timeout after reconnect grace expires and skips leave when the player reconnects", async () => {
    const logs = captureLogs();
    const room = bootOnlineRoom();
    const clients = seatOnlinePlayers(room, 4);
    startOnlineMatch(room, clients);

    const dropped = clients[3]!;
    dropped.reconnectionToken = "p4-timeout";
    const index = room.clients.findIndex((entry) => entry.sessionId === dropped.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    const pending = room.onLeave(dropped as unknown as Client, 1006);
    await Promise.resolve();
    expireGrace(room, "p4");
    await pending;

    const timeoutLeave = eventsOf(logs, "leave").find((entry) => entry.userId === "user-p4");
    assert.equal(timeoutLeave?.reason, "timeout");

    const roomB = bootOnlineRoom("online-metrics-room-b");
    const others = seatOnlinePlayers(roomB, 4);
    startOnlineMatch(roomB, others);
    const reconnecting = others[0]!;
    reconnecting.reconnectionToken = "p1-reconnect";
    const dropIndex = roomB.clients.findIndex((entry) => entry.sessionId === reconnecting.sessionId);
    if (dropIndex >= 0) roomB.clients.splice(dropIndex, 1);
    const reconnectPending = roomB.onLeave(reconnecting as unknown as Client, 1006);
    await Promise.resolve();
    const internal = roomB as unknown as {
      _reconnections?: Record<string, [string, { resolve: (value: unknown) => void }]>;
      _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
    };
    const entry = internal._reconnections?.[reconnecting.reconnectionToken ?? ""];
    assert.ok(entry);
    const timer = internal._reservedSeatTimeouts?.[reconnecting.sessionId];
    entry[1].resolve(reconnecting);
    if (timer) clearTimeout(timer);
    roomB.clients.push(reconnecting as unknown as OnlineRoom["clients"][number]);
    await reconnectPending;
    assert.equal(
      eventsOf(logs, "leave").some((leave) => leave.roomId === "online-metrics-room-b" && leave.userId === "user-p1"),
      false,
    );
  });

  it("logs account-deletion kicks", () => {
    const logs = captureLogs();
    const room = bootOnlineRoom();
    addOnlinePlayer(room, "p1", "Ada");
    assert.equal(room.kickOnlineUserForAccountDeletion("user-p1"), true);
    const kicks = eventsOf(logs, "kick");
    assert.equal(kicks.length, 1);
    assert.equal(kicks[0]?.reason, "account_deleted");
    assert.equal(kicks[0]?.userId, "user-p1");
  });

  it("does not emit online structured logs from a party LobbyRoom", () => {
    const logs = captureLogs();
    const room = new LobbyRoom();
    room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    room.onCreate({});
    const fake = onlineClient("party-1", "Ada");
    room.onJoin(fake as unknown as Client, { name: "Ada" });
    assert.equal(logs.length, 0);
  });
});

describe("POST /api/online/reports structured logs", () => {
  it("logs report_sent with reporter userId and roomId, without note text", async () => {
    const logs = captureLogs();
    const store = createMemoryModerationStore();
    registerSession(REPORTER, onlineClient("reporter-session", "Ada"), "report-room-1");

    const app = createHttpApp({
      moderation: {
        store,
        verify: async () => ({ userId: REPORTER, displayName: "Ada" }),
      },
    });

    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/online/reports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer user:reporter",
        },
        body: JSON.stringify({
          reportedUserId: TARGET,
          matchId: MATCH_ID,
          reason: "harassment",
          note: "left the match on purpose ada@example.com",
          email: "ada@example.com",
        }),
      });
      assert.equal(response.status, 201);
    } finally {
      await closeServer(server);
    }

    const reports = eventsOf(logs, "report_sent");
    assert.equal(reports.length, 1);
    assertLifecycleKeys(reports[0]!);
    assert.equal(reports[0]?.userId, REPORTER);
    assert.equal(reports[0]?.roomId, "report-room-1");
    assert.equal(reports[0]?.matchId, MATCH_ID);
    assert.equal(reports[0]?.reason, "harassment");
    const serialized = JSON.stringify(reports[0]);
    assert.equal(serialized.includes("left the match on purpose"), false);
    assert.equal(serialized.includes("ada@example.com"), false);
    assert.equal(serialized.includes(TARGET), false);
  });

  it("logs report_sent with a null roomId when the reporter is not in a room", async () => {
    const logs = captureLogs();
    const app = createHttpApp({
      moderation: {
        store: createMemoryModerationStore(),
        verify: async () => ({ userId: REPORTER, displayName: "Ada" }),
      },
    });
    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/online/reports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer user:reporter",
        },
        body: JSON.stringify({
          reportedUserId: TARGET,
          reason: "other",
        }),
      });
      assert.equal(response.status, 201);
    } finally {
      await closeServer(server);
    }

    const reports = eventsOf(logs, "report_sent");
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.roomId, null);
    assert.equal(reports[0]?.userId, REPORTER);
  });
});

function closeServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}
