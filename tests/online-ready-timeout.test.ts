import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { ClientState, Server, matchMaker } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import type { Client } from "@colyseus/core";
import { LobbyRoom, RECONNECT_GRACE_SECONDS } from "../src/rooms/LobbyRoom";
import {
  IDLE_KICK_EVENT,
  ONLINE_IDLE_KICK_CODE,
  ONLINE_IDLE_KICK_MESSAGE,
  ONLINE_IDLE_KICK_REASON,
  ONLINE_IN_MATCH_RECONNECT_GRACE_SEC,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_ROOM_NAME,
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
  setOnlineJoinAuthForTests,
} from "../src/rooms/OnlineRoom";
import { registerGameRooms } from "../src/rooms/registerRooms";
import {
  ONLINE_IDLE_STRIKE_WINDOW_MS,
  ONLINE_REQUEUE_COOLDOWN_MS,
} from "../src/online/onlineConstants";
import {
  recordIdleKick,
  resetOnlineIdleCooldownForTests,
  setOnlineIdleCooldownNowForTests,
} from "../src/online/onlineIdleCooldown";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import {
  ONLINE_AUTH_SIGN_IN_MESSAGE,
  OnlineAuthError,
  OnlineAuthErrorCode,
} from "../src/online/onlineAuth";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; reason?: string }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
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

function emit(room: OnlineRoom, type: string, client: FakeClient, message?: unknown): void {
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

async function leavePlayer(room: OnlineRoom, client: FakeClient, code = 4000): Promise<void> {
  const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
  if (index >= 0) room.clients.splice(index, 1);
  await room.onLeave(client as unknown as Client, code);
}

function idleKickPayload(client: FakeClient): {
  reason?: string;
  message?: string;
  cooldownUntil?: number | null;
  remainingMs?: number;
} | undefined {
  const sent = client.sent.find((entry) => entry.type === IDLE_KICK_EVENT);
  return sent?.payload as {
    reason?: string;
    message?: string;
    cooldownUntil?: number | null;
    remainingMs?: number;
  } | undefined;
}

describe("online ready timeout and idle kick", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("starts a 45s ready deadline when a player joins un-ready", () => {
    const { room } = { room: bootOnlineRoom() };
    const before = Date.now();
    addOnlinePlayer(room, "p1", "Ada");
    const after = Date.now();
    const deadline = room.state.players.get("p1")?.readyDeadlineAt ?? 0;
    assert.ok(deadline >= before + ONLINE_READY_DEADLINE_MS);
    assert.ok(deadline <= after + ONLINE_READY_DEADLINE_MS);
    assert.equal(room.state.players.get("p1")?.isReady, false);
  });

  it("kicks a player who misses the 45s ready deadline and starts countdown for the remaining 3 ready players", async () => {
    const room = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
      addOnlinePlayer(room, "p4", "Dee"),
    ];
    ready(room, seated[0]);
    ready(room, seated[1]);
    ready(room, seated[2]);
    assert.equal(room.state.startsAt, 0);
    assert.ok((room.state.players.get("p4")?.readyDeadlineAt ?? 0) > 0);

    advanceClock(room, ONLINE_READY_DEADLINE_MS - 1);
    assert.equal(seated[3].left.length, 0);
    assert.equal(room.state.players.has("p4"), true);

    advanceClock(room, 1);
    assert.deepEqual(idleKickPayload(seated[3]), {
      reason: ONLINE_IDLE_KICK_REASON,
      message: ONLINE_IDLE_KICK_MESSAGE,
      cooldownUntil: null,
      remainingMs: 0,
    });
    assert.deepEqual(seated[3].left, [{ code: ONLINE_IDLE_KICK_CODE, reason: ONLINE_IDLE_KICK_REASON }]);
    assert.equal(ONLINE_IDLE_KICK_CODE, 4011);
    assert.equal(ONLINE_IDLE_KICK_REASON, "idle");
    assert.equal(ONLINE_IDLE_KICK_MESSAGE, "You were removed for not readying up");

    await leavePlayer(room, seated[3], ONLINE_IDLE_KICK_CODE);
    assert.equal(room.state.players.has("p4"), false);
    assert.equal(room.state.connectedCount, 3);
    assert.ok(room.state.startsAt > 0);

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);
  });

  it("does not kick a player who readies up just before the 45s deadline", () => {
    const room = bootOnlineRoom();
    const player = addOnlinePlayer(room, "p1", "Ada");
    advanceClock(room, ONLINE_READY_DEADLINE_MS - 1);
    ready(room, player);
    assert.equal(room.state.players.get("p1")?.isReady, true);
    assert.equal(room.state.players.get("p1")?.readyDeadlineAt, 0);

    advanceClock(room, 1);
    assert.equal(player.left.length, 0);
    assert.equal(player.sent.some((entry) => entry.type === IDLE_KICK_EVENT), false);
    assert.equal(room.state.players.has("p1"), true);
  });

  it("pauses ready deadlines during the start countdown and gives non-ready players a fresh 45s after cancel", () => {
    const room = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
    ];
    for (const client of seated) ready(room, client);
    assert.ok(room.state.startsAt > 0);
    for (const client of seated) {
      assert.equal(room.state.players.get(client.sessionId)?.readyDeadlineAt, 0);
    }

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "chart");
    for (const client of seated) {
      assert.equal(client.left.length, 0);
    }

    const lobby = bootOnlineRoom();
    const waiting = [
      addOnlinePlayer(lobby, "a", "Ada"),
      addOnlinePlayer(lobby, "b", "Bea"),
      addOnlinePlayer(lobby, "c", "Cal"),
    ];
    ready(lobby, waiting[0]);
    ready(lobby, waiting[1]);
    ready(lobby, waiting[2]);
    assert.ok(lobby.state.startsAt > 0);
    assert.equal(lobby.state.players.get("a")?.readyDeadlineAt, 0);

    const beforeCancel = Date.now();
    ready(lobby, waiting[1], false);
    const afterCancel = Date.now();
    assert.equal(lobby.state.startsAt, 0);
    const deadline = lobby.state.players.get("b")?.readyDeadlineAt ?? 0;
    assert.ok(deadline >= beforeCancel + ONLINE_READY_DEADLINE_MS);
    assert.ok(deadline <= afterCancel + ONLINE_READY_DEADLINE_MS);
    assert.equal(lobby.state.players.get("a")?.readyDeadlineAt, 0);
    assert.equal(lobby.state.players.get("c")?.readyDeadlineAt, 0);

    advanceClock(lobby, ONLINE_READY_DEADLINE_MS - 1);
    assert.equal(waiting[1].left.length, 0);
    ready(lobby, waiting[1]);
    assert.equal(lobby.state.players.get("b")?.readyDeadlineAt, 0);
  });

  it("gives a newly joined un-ready player a fresh 45s deadline when they cancel the countdown", () => {
    const room = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
    ];
    for (const client of seated) ready(room, client);
    assert.ok(room.state.startsAt > 0);

    const before = Date.now();
    addOnlinePlayer(room, "p4", "Dee");
    const after = Date.now();
    assert.equal(room.state.startsAt, 0);
    const deadline = room.state.players.get("p4")?.readyDeadlineAt ?? 0;
    assert.ok(deadline >= before + ONLINE_READY_DEADLINE_MS);
    assert.ok(deadline <= after + ONLINE_READY_DEADLINE_MS);
    assert.equal(room.state.players.get("p1")?.readyDeadlineAt, 0);
  });

  it("rejects a 4th join during the 5-minute cooldown after 3 idle kicks, then allows it after expiry", async () => {
    const room = bootOnlineRoom();
    let now = 10_000_000;
    setOnlineIdleCooldownNowForTests(() => now);
    setOnlineJoinAuthForTests(async () => ({ userId: "cooldown-user", displayName: "Ada" }));

    recordIdleKick("cooldown-user", now);
    now += 1_000;
    recordIdleKick("cooldown-user", now);
    now += 1_000;
    recordIdleKick("cooldown-user", now);

    await assert.rejects(
      () => room.onAuth({ sessionId: "join-1" } as Client, {}, { headers: new Headers() }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /REQUEUE_COOLDOWN/);
        assert.match(error.message, /You're on a short cooldown for not readying up/);
        assert.match(error.message, /remainingMs=/);
        assert.match(error.message, /cooldownUntil=/);
        return true;
      },
    );

    now += ONLINE_REQUEUE_COOLDOWN_MS;
    const auth = await room.onAuth({ sessionId: "join-2" } as Client, {}, { headers: new Headers() });
    assert.equal(auth.userId, "cooldown-user");
    assert.equal(ONLINE_IDLE_STRIKE_WINDOW_MS, 10 * 60 * 1000);
  });

  it("uses a 15s reconnect grace during online ready-up, 30s in-match, and keeps party grace at 120s", async () => {
    assert.equal(ONLINE_READY_DISCONNECT_GRACE_SEC, 15);
    assert.equal(RECONNECT_GRACE_SECONDS, 120);

    const online = bootOnlineRoom();
    const client = addOnlinePlayer(online, "p1", "Ada") as FakeClient & { reconnectionToken?: string };
    client.reconnectionToken = "p1-grace";
    const index = online.clients.findIndex((entry) => entry.sessionId === client.sessionId);
    if (index >= 0) online.clients.splice(index, 1);
    const pending = online.onLeave(client as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(online.state.players.get("p1")?.isConnected, false);
    assert.equal(online.state.players.has("p1"), true);
    assert.equal(graceTimeoutMs(online, "p1"), ONLINE_READY_DISCONNECT_GRACE_SEC * 1000);
    resolveGrace(online, client);
    await pending;
    assert.equal(online.state.players.get("p1")?.isConnected, true);
    assert.equal(online.state.players.has("p1"), true);

    const dropped = online.clients.findIndex((entry) => entry.sessionId === client.sessionId);
    if (dropped >= 0) online.clients.splice(dropped, 1);
    const pendingAgain = online.onLeave(client as unknown as Client, 1006);
    await Promise.resolve();
    expireGrace(online, "p1");
    await pendingAgain;
    assert.equal(online.state.players.has("p1"), false);

    const match = bootOnlineRoom();
    const matchClients = [
      addOnlinePlayer(match, "m1", "Ada"),
      addOnlinePlayer(match, "m2", "Bea"),
      addOnlinePlayer(match, "m3", "Cal"),
      addOnlinePlayer(match, "m4", "Dee"),
    ];
    const matchClient = matchClients[0] as FakeClient & { reconnectionToken?: string };
    matchClient.reconnectionToken = "m1-grace";
    match.state.phase = "chart";
    const matchIndex = match.clients.findIndex((entry) => entry.sessionId === matchClient.sessionId);
    if (matchIndex >= 0) match.clients.splice(matchIndex, 1);
    const matchPending = match.onLeave(matchClient as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(graceTimeoutMs(match, "m1"), ONLINE_IN_MATCH_RECONNECT_GRACE_SEC * 1000);
    expireGrace(match, "m1");
    await matchPending;

    const party = new LobbyRoom();
    party.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    party.onCreate({});
    const partyClient = {
      sessionId: "party-1",
      reconnectionToken: "party-grace",
      send() {},
    };
    party.clients.push(partyClient as unknown as LobbyRoom["clients"][number]);
    party.onJoin(partyClient as unknown as Client, { name: "Ada" });
    const partyIndex = party.clients.findIndex((entry) => entry.sessionId === "party-1");
    if (partyIndex >= 0) party.clients.splice(partyIndex, 1);
    const partyPending = party.onLeave(partyClient as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(graceTimeoutMs(party, "party-1"), RECONNECT_GRACE_SECONDS * 1000);
    expirePartyGrace(party, "party-1");
    await partyPending;
  });
});

describe("online ready-up disconnect grace", () => {
  let server: Server;
  let port = 0;

  before(async () => {
    setOnlineJoinAuthForTests(async (request) => {
      const userId = typeof request.options?.userId === "string" ? request.options.userId.trim() : "";
      const displayName = typeof request.options?.name === "string" ? request.options.name.trim() : "";
      if (!userId || !displayName) {
        throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_REQUIRED, ONLINE_AUTH_SIGN_IN_MESSAGE);
      }
      return { userId, displayName };
    });

    server = new Server({
      greet: false,
      gracefullyShutdown: false,
      transport: new WebSocketTransport({ pingInterval: 0 }),
    });
    registerGameRooms(server);
    await server.listen(0);
    const address = server.transport.server?.address();
    assert.ok(address && typeof address === "object");
    port = address.port;
  });

  after(async () => {
    setOnlineJoinAuthForTests(null);
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    await disposeLiveRooms();
    await server.gracefullyShutdown(false);
  });

  afterEach(async () => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    await disposeLiveRooms();
  });

  async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await response.json() as Record<string, unknown>;
    return { status: response.status, json };
  }

  it("keeps the seat when a ready-up player reconnects within 15s, and drops it after the grace expires", async () => {
    const created = await post(`/matchmake/create/${ONLINE_ROOM_NAME}`, {
      userId: "grace-user-1",
      name: "Ada",
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const roomId = String(created.json.roomId);
    const sessionId = String(created.json.sessionId);
    const room = () => matchMaker.getLocalRoomById(roomId) as OnlineRoom;
    const socket = await openSocket(port, {
      processId: String(created.json.processId),
      roomId,
      sessionId,
    }, room());
    const liveClient = room().clients.find((entry) => entry.sessionId === sessionId);
    const token = String(
      (liveClient as { reconnectionToken?: string } | undefined)?.reconnectionToken
      ?? created.json.reconnectionToken
      ?? "",
    );
    assert.equal(token.length > 0, true);

    socket.close(1000);
    await waitFor(() => room().state.players.get(sessionId)?.isConnected === false
      && room().state.players.has(sessionId));
    assert.equal(graceTimeoutMs(room(), sessionId), ONLINE_READY_DISCONNECT_GRACE_SEC * 1000);

    const reconnection = await post(`/matchmake/reconnect/${roomId}`, {
      reconnectionToken: token,
    });
    assert.equal(reconnection.status, 200, JSON.stringify(reconnection.json));
    const restored = await openSocket(port, {
      processId: String(reconnection.json.processId ?? created.json.processId),
      roomId,
      sessionId,
      reconnectionToken: token,
    }, room());
    await waitFor(() => room().state.players.get(sessionId)?.isConnected === true);
    assert.equal(room().state.players.has(sessionId), true);

    restored.close(1000);
    await waitFor(() => room().state.players.get(sessionId)?.isConnected === false
      && room().state.players.has(sessionId));
    expireGrace(room(), sessionId);
    await waitFor(() => !room().state.players.has(sessionId), 5000);
    assert.equal(room().state.players.has(sessionId), false);
  });
});

function graceTimeoutMs(room: OnlineRoom | LobbyRoom, sessionId: string): number | undefined {
  return (room as unknown as {
    _reservedSeatTimeouts?: Record<string, { _idleTimeout?: number }>;
  })._reservedSeatTimeouts?.[sessionId]?._idleTimeout;
}

function expireGrace(room: OnlineRoom, sessionId: string): void {
  expirePartyGrace(room, sessionId);
}

function resolveGrace(room: OnlineRoom, client: FakeClient & { reconnectionToken?: string }): void {
  const internal = room as unknown as {
    _reconnections?: Record<string, [string, { resolve: (value: unknown) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  };
  const token = client.reconnectionToken ?? "";
  const entry = internal._reconnections?.[token];
  assert.ok(entry, "grace reservation was not armed");
  const timer = internal._reservedSeatTimeouts?.[client.sessionId];
  if (timer) clearTimeout(timer);
  if (!room.clients.some((existing) => existing.sessionId === client.sessionId)) {
    room.clients.push(client as unknown as OnlineRoom["clients"][number]);
  }
  entry[1].resolve(client);
}

function expirePartyGrace(room: OnlineRoom | LobbyRoom, sessionId: string): void {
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

function clearSeatTimers(room: {
  _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  _reservedSeats?: Record<string, unknown>;
  _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
}): void {
  for (const timeout of Object.values(room._reservedSeatTimeouts ?? {})) {
    clearTimeout(timeout);
  }
  if (room._reservedSeatTimeouts) {
    for (const sessionId of Object.keys(room._reservedSeatTimeouts)) {
      delete room._reservedSeatTimeouts[sessionId];
    }
  }
  if (room._reservedSeats) {
    for (const sessionId of Object.keys(room._reservedSeats)) {
      delete room._reservedSeats[sessionId];
    }
  }
  if (room._autoDisposeTimeout) {
    clearTimeout(room._autoDisposeTimeout);
    room._autoDisposeTimeout = undefined;
  }
}

async function disposeLiveRooms(): Promise<void> {
  const listings = await matchMaker.query();
  for (const listing of listings) {
    const room = matchMaker.getLocalRoomById(listing.roomId);
    if (!room) continue;
    clearSeatTimers(room as unknown as Parameters<typeof clearSeatTimers>[0]);
    try {
      await room.disconnect();
    } catch {
      // The room may already be disposing after the last client left.
    }
    clearSeatTimers(room as unknown as Parameters<typeof clearSeatTimers>[0]);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error("timed out waiting for online ready-up condition");
}

async function openSocket(
  port: number,
  seat: { processId: string; roomId: string; sessionId: string; reconnectionToken?: string },
  room: OnlineRoom,
): Promise<WebSocket> {
  const token = seat.reconnectionToken ? `&reconnectionToken=${encodeURIComponent(seat.reconnectionToken)}` : "";
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/${seat.processId}/${seat.roomId}?sessionId=${seat.sessionId}${token}`,
  );
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (event) => {
    const bytes = Buffer.from(event.data as ArrayBuffer);
    if (bytes[0] === 10) ws.send(Buffer.from([10]));
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error(`socket failed for ${seat.sessionId}`)));
  });
  await waitFor(() => {
    const client = room.clients.find((entry) => entry.sessionId === seat.sessionId);
    return client?.state === ClientState.JOINED && room.state.players.has(seat.sessionId);
  });
  return ws;
}
