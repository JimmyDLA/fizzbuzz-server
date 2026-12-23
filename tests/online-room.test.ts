import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { ClientState, ErrorCode, Server, matchMaker } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import type { Client } from "@colyseus/core";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import {
  MIN_ONLINE_CONNECTED_PLAYERS,
  ONLINE_ROOM_NAME,
  ONLINE_TOTAL_ROUNDS,
  OnlineRoom,
  setOnlineJoinAuthForTests,
} from "../src/rooms/OnlineRoom";
import { registerGameRooms } from "../src/rooms/registerRooms";
import { MAX_ROOM_PLAYERS, MIN_CONNECTED_PLAYERS } from "../src/rooms/connectedPlayers";
import { isCanonicalRoomCode } from "../src/rooms/roomCodes";
import { RETURN_TO_LOBBY_MESSAGE, SET_ROUNDS_MESSAGE } from "../src/rooms/matchLength";
import {
  DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
  ONLINE_AUTH_SIGN_IN_MESSAGE,
  OnlineAuthError,
  OnlineAuthErrorCode,
} from "../src/online/onlineAuth";
import {
  clearOnlineSessionRegistry,
  getRegisteredSession,
} from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import { Player } from "../src/rooms/schema/LobbyState";
import { client as fakeClient } from "./helpers";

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
  room.onCreate({});
  return room;
}

function advanceClock(room: OnlineRoom, ms: number): void {
  const clock = room.clock as unknown as { now: () => number; currentTime: number; tick: () => void };
  const target = clock.currentTime + ms;
  clock.now = () => target;
  clock.tick();
}

function finishOnlineCountdown(room: OnlineRoom, ms = 5000): void {
  advanceClock(room, ms);
}

function bootPartyRoom(): LobbyRoom {
  const room = new LobbyRoom();
  room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
  room.onCreate({});
  return room;
}

function addOnlinePlayer(room: OnlineRoom, id: string, name: string, ready = false): FakeClient {
  const fake = onlineClient(id, name);
  room.onJoin(fake as unknown as Client, { name: "Ignored Spoof" });
  const player = room.state.players.get(id);
  if (player) player.isReady = ready;
  if (!room.clients.some((entry) => entry.sessionId === id)) {
    room.clients.push(fake as unknown as OnlineRoom["clients"][number]);
  }
  return fake;
}

function addPartyPlayer(room: LobbyRoom, id: string, name: string): void {
  const player = new Player();
  player.id = id;
  player.name = name;
  player.isConnected = true;
  room.state.players.set(id, player);
  room.clients.push(fakeClient(id) as unknown as LobbyRoom["clients"][number]);
}

function emit(room: LobbyRoom | OnlineRoom, type: string, client: FakeClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, client, message);
}

describe("online room rules", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("uses 12 seats, a 3-player start, 10 fixed rounds, and no party room code", () => {
    const room = bootOnlineRoom();
    assert.equal(room.maxClients, MAX_ROOM_PLAYERS);
    assert.equal(room.maxClients, 12);
    assert.equal(room.autoDispose, true);
    assert.equal(MIN_ONLINE_CONNECTED_PLAYERS, 3);
    assert.equal(room.state.totalRounds, ONLINE_TOTAL_ROUNDS);
    assert.equal(room.state.totalRounds, 10);
    assert.equal(isCanonicalRoomCode(String(room.roomId ?? "")), false);
    assert.equal(new LobbyRoom().maxClients, 12);
    assert.equal(MIN_CONNECTED_PLAYERS, 2);
  });

  it("keeps party rooms at a 2-player start while online rooms need 3", () => {
    const party = bootPartyRoom();
    addPartyPlayer(party, "a", "Ada");
    addPartyPlayer(party, "b", "Bea");
    party.state.players.get("a")!.isReady = true;
    party.state.players.get("b")!.isReady = true;
    party.checkAllReady();
    assert.equal(party.state.phase, "chart");

    const online = bootOnlineRoom();
    const first = addOnlinePlayer(online, "p1", "Cal");
    const second = addOnlinePlayer(online, "p2", "Dee");
    emit(online, "ready", first, { isReady: true });
    emit(online, "ready", second, { isReady: true });
    online.checkAllReady();
    assert.equal(online.state.phase, "lobby");

    const third = addOnlinePlayer(online, "p3", "Eve");
    emit(online, "ready", first, { isReady: true });
    emit(online, "ready", second, { isReady: true });
    emit(online, "ready", third, { isReady: true });
    assert.equal(online.state.phase, "lobby");
    assert.ok(online.state.startsAt > 0);
    finishOnlineCountdown(online);
    assert.equal(online.state.phase, "chart");
    assert.equal(online.locked, true);
    assert.equal(online.state.startsAt, 0);
  });

  it("uses the verified display name and ignores a client-supplied name", () => {
    const room = bootOnlineRoom();
    addOnlinePlayer(room, "p1", "Ada");
    assert.equal(room.state.players.get("p1")?.name, "Ada");
  });

  it("rejoins an OnlineRoom seat by verified userId, not display name", () => {
    const room = bootOnlineRoom();
    const ada = addOnlinePlayer(room, "ada-1", "Ada");
    const player = room.state.players.get("ada-1");
    assert.ok(player);
    player.score = 12;
    player.drinks = 2;
    player.isConnected = false;

    const renamed = onlineClient("ada-2", "Renamed Ada");
    renamed.auth = { userId: "user-ada-1", displayName: "Renamed Ada" };
    room.onJoin(renamed as unknown as Client, { name: "Spoof" });
    const restored = room.state.players.get("ada-2");
    assert.equal(room.state.players.has("ada-1"), false);
    assert.equal(restored?.userId, "user-ada-1");
    assert.equal(restored?.name, "Renamed Ada");
    assert.equal(restored?.score, 12);
    assert.equal(restored?.drinks, 2);

    const other = onlineClient("bea-1", "Ada");
    other.auth = { userId: "user-bea", displayName: "Ada" };
    room.onJoin(other as unknown as Client, { name: "Ada" });
    assert.equal(room.state.players.get("bea-1")?.score, 0);
    assert.equal(room.state.players.get("ada-2")?.score, 12);
    assert.equal(ada.auth?.userId, "user-ada-1");
  });

  it("registers the online session on join and clears it when the seat is gone", async () => {
    const room = bootOnlineRoom();
    const joined = addOnlinePlayer(room, "p1", "Ada");
    assert.equal(getRegisteredSession("user-p1")?.client, joined);

    const index = room.clients.findIndex((entry) => entry.sessionId === joined.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    await room.onLeave(joined as unknown as Client, 4000);
    assert.equal(getRegisteredSession("user-p1"), undefined);
  });

  it("rejects missing online credentials in onAuth", async () => {
    const room = bootOnlineRoom();
    await assert.rejects(
      () => room.onAuth(fakeClient("anon"), {}, { headers: new Headers() }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /AUTH_REQUIRED/);
        assert.match(error.message, new RegExp(ONLINE_AUTH_SIGN_IN_MESSAGE));
        return true;
      },
    );
  });

  it("rejects onAuth when the saved display name fails moderation", async () => {
    const room = bootOnlineRoom();
    setOnlineJoinAuthForTests(async () => {
      throw new OnlineAuthError(
        OnlineAuthErrorCode.DISPLAY_NAME_NOT_ALLOWED,
        DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
        403,
      );
    });
    await assert.rejects(
      () => room.onAuth(fakeClient("named"), {}, { headers: new Headers() }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /DISPLAY_NAME_NOT_ALLOWED/);
        assert.match(error.message, /pick a new display name/);
        assert.equal(error.message.toLowerCase().includes("fuck"), false);
        return true;
      },
    );
  });

  it("ignores host powers and keeps the match at 10 rounds", () => {
    const room = bootOnlineRoom();
    const host = addOnlinePlayer(room, "p1", "Ada");
    addOnlinePlayer(room, "p2", "Bea");
    addOnlinePlayer(room, "p3", "Cal");
    assert.equal(room.state.players.get("p1")?.isHost, true);

    emit(room, SET_ROUNDS_MESSAGE, host, { rounds: 20 });
    assert.equal(room.state.totalRounds, 10);

    room.state.phase = "gameover";
    emit(room, RETURN_TO_LOBBY_MESSAGE, host);
    assert.equal(room.state.phase, "gameover");

    emit(room, "dev_start_wheel", host, { type: "BR", category: "Trivia", selectedPlayers: ["p1", "p2", "p3"] });
    assert.notEqual(room.state.phase, "wheel");
  });

  it("locks on match start, stays locked after a seat opens, and unlocks if start is cancelled", async () => {
    const room = bootOnlineRoom();
    const players = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
      addOnlinePlayer(room, "p4", "Dee"),
    ];
    for (const player of players) emit(room, "ready", player, { isReady: true });
    assert.equal(room.state.phase, "lobby");
    assert.ok(room.state.startsAt > 0);
    finishOnlineCountdown(room);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);

    const leaving = players[3];
    const index = room.clients.findIndex((entry) => entry.sessionId === leaving.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    await room.onLeave(leaving as unknown as Client, 4000);
    assert.equal(room.locked, true);
    assert.ok(room.clients.length < room.maxClients);

    room.cancelMatchStart();
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);
  });
});

describe("online matchmaking pool", () => {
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

  function joinBody(index: number): { userId: string; name: string } {
    return { userId: `online-user-${index}-${Math.random().toString(16).slice(2)}`, name: `Player${index}` };
  }

  it("never lets joinOrCreate(online) pick a party lobby", async () => {
    const party = await post("/matchmake/create/lobby", { name: "PartyHost" });
    assert.equal(party.status, 200, JSON.stringify(party.json));
    const partyId = String(party.json.roomId);
    assert.equal(isCanonicalRoomCode(partyId), true);

    const online = await post(`/matchmake/joinOrCreate/${ONLINE_ROOM_NAME}`, joinBody(1));
    assert.equal(online.status, 200, JSON.stringify(online.json));
    const onlineId = String(online.json.roomId);
    assert.notEqual(onlineId, partyId);
    assert.equal(isCanonicalRoomCode(onlineId), false);

    const listing = await matchMaker.getRoomById(onlineId);
    assert.equal(listing.name, ONLINE_ROOM_NAME);

    const partyRoom = matchMaker.getLocalRoomById(partyId) as LobbyRoom;
    const onlineRoom = matchMaker.getLocalRoomById(onlineId) as OnlineRoom;
    assert.equal(partyRoom.state.totalRounds, 10);
    assert.equal(onlineRoom.state.totalRounds, 10);
    assert.equal((partyRoom as unknown as { minConnectedPlayers: number }).minConnectedPlayers, 2);
    assert.equal((onlineRoom as unknown as { minConnectedPlayers: number }).minConnectedPlayers, 3);
    await disposeLiveRooms();
  });

  it("sends joinOrCreate(online) to the fullest open room", async () => {
    const first = await post(`/matchmake/joinOrCreate/${ONLINE_ROOM_NAME}`, joinBody(11));
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const smallerId = String(first.json.roomId);

    const created = await post(`/matchmake/create/${ONLINE_ROOM_NAME}`, joinBody(12));
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const fullerId = String(created.json.roomId);
    assert.notEqual(fullerId, smallerId);

    const secondSeat = await post(`/matchmake/joinById/${fullerId}`, joinBody(13));
    assert.equal(secondSeat.status, 200, JSON.stringify(secondSeat.json));
    const thirdSeat = await post(`/matchmake/joinById/${fullerId}`, joinBody(14));
    assert.equal(thirdSeat.status, 200, JSON.stringify(thirdSeat.json));

    const smaller = await matchMaker.getRoomById(smallerId);
    const fuller = await matchMaker.getRoomById(fullerId);
    assert.equal(smaller.clients, 1);
    assert.equal(fuller.clients, 3);

    const routed = await post(`/matchmake/joinOrCreate/${ONLINE_ROOM_NAME}`, joinBody(15));
    assert.equal(routed.status, 200, JSON.stringify(routed.json));
    assert.equal(String(routed.json.roomId), fullerId);
    await disposeLiveRooms();
  });

  it("creates a second online room when the 13th player arrives", async () => {
    const seats: Array<Record<string, unknown>> = [];
    const first = await post(`/matchmake/create/${ONLINE_ROOM_NAME}`, joinBody(21));
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const roomId = String(first.json.roomId);
    seats.push(first.json);

    for (let index = 2; index <= MAX_ROOM_PLAYERS; index++) {
      const joined = await post(`/matchmake/joinById/${roomId}`, joinBody(20 + index));
      assert.equal(joined.status, 200, JSON.stringify(joined.json));
      seats.push(joined.json);
    }

    const listing = await matchMaker.getRoomById(roomId);
    assert.equal(listing.clients, MAX_ROOM_PLAYERS);
    assert.equal(listing.locked, true);

    const thirteenth = await post(`/matchmake/joinOrCreate/${ONLINE_ROOM_NAME}`, joinBody(40));
    assert.equal(thirteenth.status, 200, JSON.stringify(thirteenth.json));
    assert.notEqual(String(thirteenth.json.roomId), roomId);

    const second = await matchMaker.getRoomById(String(thirteenth.json.roomId));
    assert.equal(second.name, ONLINE_ROOM_NAME);
    assert.equal(second.clients, 1);
    assert.equal(seats.length, MAX_ROOM_PLAYERS);
  });

  it("locks on match start, rejects a mid-match join after a seat opens, and unlocks when start is cancelled", async () => {
    const sockets: WebSocket[] = [];
    const seats: Array<Record<string, unknown>> = [];
    try {
      for (let index = 1; index <= 4; index++) {
        const joined = index === 1
          ? await post(`/matchmake/create/${ONLINE_ROOM_NAME}`, joinBody(50 + index))
          : await post(`/matchmake/joinById/${String(seats[0].roomId)}`, joinBody(50 + index));
        assert.equal(joined.status, 200, JSON.stringify(joined.json));
        seats.push(joined.json);
      }
      const roomId = String(seats[0].roomId);
      const room = () => matchMaker.getLocalRoomById(roomId) as OnlineRoom;
      for (const seat of seats) {
        sockets.push(await openSocket(port, {
          processId: String(seat.processId),
          roomId,
          sessionId: String(seat.sessionId),
        }, room()));
      }
      await waitFor(() => room().clients.length === 4 && room().state.players.size === 4);

      room().state.players.forEach((player) => {
        player.isReady = true;
      });
      room().checkAllReady();
      await waitFor(() => room().state.startsAt > 0);
      await waitFor(() => room().state.phase === "chart" && room().locked === true, 8000);

      const listingLocked = await matchMaker.getRoomById(roomId);
      assert.equal(listingLocked.locked, true);

      sockets[3].close(4000);
      await waitFor(() => room().clients.length === 3 && room().locked === true);

      const midMatch = await post(`/matchmake/joinById/${roomId}`, joinBody(60));
      assert.notEqual(midMatch.status, 200);
      assert.equal(midMatch.json.code, ErrorCode.MATCHMAKE_INVALID_ROOM_ID);

      const expiredSeat = await post(`/matchmake/reconnect/${roomId}`, {
        reconnectionToken: String(seats[3].reconnectionToken ?? "expired-seat"),
      });
      assert.notEqual(expiredSeat.status, 200);

      const poolJoin = await post(`/matchmake/joinOrCreate/${ONLINE_ROOM_NAME}`, joinBody(61));
      assert.equal(poolJoin.status, 200, JSON.stringify(poolJoin.json));
      assert.notEqual(String(poolJoin.json.roomId), roomId);

      room().cancelMatchStart();
      await waitFor(() => room().state.phase === "lobby" && room().locked === false);

      const afterCancel = await post(`/matchmake/joinById/${roomId}`, joinBody(62));
      assert.equal(afterCancel.status, 200, JSON.stringify(afterCancel.json));
    } finally {
      for (const socket of sockets) {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(4000);
        }
      }
      await disposeLiveRooms();
    }
  });

  it("disposes an empty online room", async () => {
    const created = await post(`/matchmake/create/${ONLINE_ROOM_NAME}`, joinBody(70));
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const roomId = String(created.json.roomId);
    const room = matchMaker.getLocalRoomById(roomId) as OnlineRoom;
    assert.equal(room.autoDispose, true);

    const socket = await openSocket(port, {
      processId: String(created.json.processId),
      roomId,
      sessionId: String(created.json.sessionId),
    }, room);
    socket.close(4000);

    await waitFor(() => matchMaker.getLocalRoomById(roomId) == null, 5000);
    const listings = await matchMaker.query();
    assert.equal(listings.some((listing) => listing.roomId === roomId), false);
    await disposeLiveRooms();
  });
});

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
  throw new Error("timed out waiting for online room condition");
}

async function openSocket(
  port: number,
  seat: { processId: string; roomId: string; sessionId: string },
  room: OnlineRoom,
): Promise<WebSocket> {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/${seat.processId}/${seat.roomId}?sessionId=${seat.sessionId}`,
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
