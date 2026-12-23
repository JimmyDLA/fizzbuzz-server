import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { CloseCode, type Client } from "@colyseus/core";
import { Client as ColyseusClient } from "@colyseus/sdk";
import { ONLINE_ROOM_NAME, OnlineRoom } from "../src/rooms/OnlineRoom";
import {
  SESSION_REPLACED_CLOSE_CODE,
  clearOnlineSessionRegistry,
  getRegisteredSession,
} from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import {
  COUNTDOWN_CANCELLED_EVENT,
  COUNTDOWN_CANCEL_NEW_PLAYER,
} from "../src/online/onlineConstants";
import { signOnlineTestToken } from "../src/online/onlineTestAuth";
import { toHttpEndpoint } from "../src/sim/parseSimArgs";
import { countConnectedPlayers } from "../src/rooms/connectedPlayers";
import {
  delay,
  disposeLiveRooms,
  liveOnlineRoom,
  startEphemeralOnlineServer,
  stopEphemeralOnlineServer,
  waitFor,
  type EphemeralOnlineServer,
} from "./onlineHarness";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface FakeClient {
  sessionId: string;
  auth: { userId: string; displayName: string };
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; data?: string }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
}

function onlineClient(sessionId: string, userId: string, displayName: string): FakeClient {
  return {
    sessionId,
    auth: { userId, displayName },
    sent: [],
    left: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave(code, data) {
      this.left.push({ code, data });
    },
    enqueueRaw() {},
  };
}

function bootOnlineRoom(): OnlineRoom {
  const room = new OnlineRoom();
  room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
  room.onCreate({});
  return room;
}

function joinRoom(room: OnlineRoom, client: FakeClient): void {
  if (!room.clients.some((entry) => entry.sessionId === client.sessionId)) {
    room.clients.push(client as unknown as OnlineRoom["clients"][number]);
  }
  room.onJoin(client as unknown as Client, { name: client.auth.displayName });
}

function seatsForUser(room: OnlineRoom, userId: string): string[] {
  const ids: string[] = [];
  room.state.players.forEach((player, sessionId) => {
    if (player.userId === userId) ids.push(sessionId);
  });
  return ids;
}

function assertSingleSeat(room: OnlineRoom, userId: string, sessionId: string): void {
  assert.deepEqual(seatsForUser(room, userId), [sessionId]);
  assert.equal(room.state.players.size, seatsForUser(room, userId).length + otherUserCount(room, userId));
  assert.equal(countConnectedPlayers(room.state.players), room.state.connectedCount);
  const player = room.state.players.get(sessionId);
  assert.ok(player);
  assert.equal(player.userId, userId);
  assert.equal(player.isConnected, true);
}

function otherUserCount(room: OnlineRoom, userId: string): number {
  let count = 0;
  room.state.players.forEach((player) => {
    if (player.userId !== userId) count += 1;
  });
  return count;
}

async function leaveRoom(room: OnlineRoom, client: FakeClient, code: number): Promise<void> {
  const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
  if (index >= 0) room.clients.splice(index, 1);
  await room.onLeave(client as unknown as Client, code);
}

describe("online duplicate session replacement", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
  });

  it("keeps one seat when the same userId joins again while the first session is still connected", () => {
    const room = bootOnlineRoom();
    const first = onlineClient("jimmy-1", USER_A, "JIMMY DLA");
    joinRoom(room, first);
    room.state.players.get("jimmy-1")!.score = 7;

    const second = onlineClient("jimmy-2", USER_A, "JIMMY DLA");
    joinRoom(room, second);

    assertSingleSeat(room, USER_A, "jimmy-2");
    assert.equal(room.state.players.has("jimmy-1"), false);
    assert.equal(room.state.players.get("jimmy-2")?.score, 7);
    assert.equal(room.state.players.size, 1);
    assert.equal(room.state.connectedCount, 1);
    assert.equal(getRegisteredSession(USER_A)?.client, second);
    assert.deepEqual(first.left, [{ code: SESSION_REPLACED_CLOSE_CODE, data: "SESSION_REPLACED" }]);
  });

  it("does not let the replaced session's leave remove the active seat", async () => {
    const room = bootOnlineRoom();
    const first = onlineClient("jimmy-1", USER_A, "JIMMY DLA");
    joinRoom(room, first);
    const second = onlineClient("jimmy-2", USER_A, "JIMMY DLA");
    joinRoom(room, second);

    await leaveRoom(room, first, SESSION_REPLACED_CLOSE_CODE);

    assertSingleSeat(room, USER_A, "jimmy-2");
    assert.equal(getRegisteredSession(USER_A)?.client, second);
    assert.equal(room.listOnlineUserIds().includes(USER_A), true);
  });

  it("rejoins during the ready-up grace window without leaving a ghost seat", async () => {
    const room = bootOnlineRoom();
    const first = onlineClient("jimmy-1", USER_A, "JIMMY DLA");
    joinRoom(room, first);
    room.state.players.get("jimmy-1")!.score = 4;

    const pendingLeave = leaveRoom(room, first, 1006);
    await waitFor(() => room.state.players.get("jimmy-1")?.isConnected === false, 1000, "grace disconnect");

    const second = onlineClient("jimmy-2", USER_A, "JIMMY DLA");
    joinRoom(room, second);

    assertSingleSeat(room, USER_A, "jimmy-2");
    assert.equal(room.state.players.get("jimmy-2")?.score, 4);

    await pendingLeave;
    assertSingleSeat(room, USER_A, "jimmy-2");
    assert.equal(getRegisteredSession(USER_A)?.client, second);
  });

  it("restores one seat after a consented leave and immediate rejoin", async () => {
    const room = bootOnlineRoom();
    const first = onlineClient("jimmy-1", USER_A, "JIMMY DLA");
    joinRoom(room, first);
    await leaveRoom(room, first, CloseCode.CONSENTED);
    assert.equal(room.state.players.size, 0);

    const second = onlineClient("jimmy-2", USER_A, "JIMMY DLA");
    joinRoom(room, second);
    assertSingleSeat(room, USER_A, "jimmy-2");
  });

  it("replaces a still-connected seat when rejoin onJoin beats the previous leave", async () => {
    const room = bootOnlineRoom();
    const first = onlineClient("jimmy-1", USER_A, "JIMMY DLA");
    joinRoom(room, first);

    const second = onlineClient("jimmy-2", USER_A, "JIMMY DLA");
    joinRoom(room, second);
    assertSingleSeat(room, USER_A, "jimmy-2");

    await leaveRoom(room, first, CloseCode.CONSENTED);
    assertSingleSeat(room, USER_A, "jimmy-2");
    assert.equal(getRegisteredSession(USER_A)?.client, second);
  });

  it("does not cancel the start countdown as a new player when replacing the same userId", () => {
    const room = bootOnlineRoom();
    const broadcasts: Array<{ type: string; payload: unknown }> = [];
    room.broadcast = ((type: string, payload: unknown) => {
      broadcasts.push({ type, payload });
    }) as OnlineRoom["broadcast"];

    const ada = onlineClient("ada-1", USER_A, "Ada");
    const bea = onlineClient("bea-1", USER_B, "Bea");
    const cal = onlineClient("cal-1", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Cal");
    joinRoom(room, ada);
    joinRoom(room, bea);
    joinRoom(room, cal);
    room.state.players.get("ada-1")!.isReady = true;
    room.state.players.get("bea-1")!.isReady = true;
    room.state.players.get("cal-1")!.isReady = true;
    room.checkAllReady();
    assert.ok(room.state.startsAt > 0);

    const adaAgain = onlineClient("ada-2", USER_A, "Ada");
    joinRoom(room, adaAgain);

    const newPlayerCancels = broadcasts.filter((entry) => {
      if (entry.type !== COUNTDOWN_CANCELLED_EVENT) return false;
      const payload = entry.payload as { reason?: string };
      return payload.reason === COUNTDOWN_CANCEL_NEW_PLAYER;
    });
    assert.equal(newPlayerCancels.length, 0);
    assert.equal(seatsForUser(room, USER_A).length, 1);
    assert.equal(room.state.players.size, 3);
    assert.equal(room.state.connectedCount, 3);
  });
});

describe("online duplicate session matchmaking", () => {
  let harness: EphemeralOnlineServer;

  before(async () => {
    harness = await startEphemeralOnlineServer({
      startCountdownMs: 5_000,
      readyDeadlineMs: 5_000,
    });
  });

  after(async () => {
    await stopEphemeralOnlineServer(harness);
  });

  afterEach(async () => {
    await disposeLiveRooms();
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
  });

  async function joinOnline(userId: string, displayName: string) {
    const token = await signOnlineTestToken({ userId, displayName });
    const client = new ColyseusClient(toHttpEndpoint(harness.url));
    const room = await client.joinOrCreate(ONLINE_ROOM_NAME, { accessToken: token });
    room.reconnection.enabled = false;
    room.onMessage("*", () => undefined);
    return room;
  }

  async function safeLeave(room: { leave: (consented?: boolean) => Promise<unknown> }): Promise<void> {
    try {
      await Promise.race([
        room.leave(true),
        delay(400),
      ]);
    } catch {
      // The socket may already be closed after session replacement.
    }
  }

  function roomSnapshot(roomId: string) {
    const room = liveOnlineRoom(roomId);
    const players: Array<{ sessionId: string; userId: string; connected: boolean }> = [];
    room.state.players.forEach((player, sessionId) => {
      players.push({ sessionId, userId: player.userId, connected: player.isConnected });
    });
    return {
      size: room.state.players.size,
      connectedCount: room.state.connectedCount,
      clients: room.clients.length,
      players,
    };
  }

  it("keeps one player when two joinOrCreate calls race for the same userId", async () => {
    const [first, second] = await Promise.all([
      joinOnline(USER_A, "JIMMY DLA"),
      joinOnline(USER_A, "JIMMY DLA"),
    ]);
    try {
      await delay(150);
      const roomIds = new Set([first.roomId, second.roomId]);
      assert.equal(roomIds.size, 1);
      const snapshot = roomSnapshot(first.roomId);
      assert.equal(snapshot.size, 1, JSON.stringify(snapshot));
      assert.equal(snapshot.connectedCount, 1);
      assert.equal(snapshot.players.filter((player) => player.userId === USER_A).length, 1);
      const liveSession = snapshot.players[0]?.sessionId;
      assert.ok(liveSession === first.sessionId || liveSession === second.sessionId);

      const stale = liveSession === first.sessionId ? second : first;
      await safeLeave(stale);
      await delay(80);
      const afterStaleLeave = roomSnapshot(first.roomId);
      assert.equal(afterStaleLeave.size, 1, JSON.stringify(afterStaleLeave));
      assert.equal(afterStaleLeave.players[0]?.sessionId, liveSession);
    } finally {
      await safeLeave(first);
      await safeLeave(second);
      await delay(40);
    }
  });

  it("does not duplicate the player after a rapid leave and rejoin", async () => {
    const first = await joinOnline(USER_A, "JIMMY DLA");
    const leave = safeLeave(first);
    const second = await joinOnline(USER_A, "JIMMY DLA");
    try {
      await leave;
      await delay(200);
      const snapshot = roomSnapshot(second.roomId);
      assert.equal(snapshot.size, 1, JSON.stringify(snapshot));
      assert.equal(snapshot.connectedCount, 1);
      assert.equal(snapshot.players[0]?.userId, USER_A);
      assert.equal(snapshot.players[0]?.sessionId, second.sessionId);
    } finally {
      await safeLeave(second);
      await delay(40);
    }
  });

  it("rejoins the same userId during disconnect grace with one connected seat", async () => {
    const first = await joinOnline(USER_A, "JIMMY DLA");
    const roomId = first.roomId;
    first.connection.close();
    await waitFor(() => {
      try {
        return liveOnlineRoom(roomId).state.players.get(first.sessionId)?.isConnected === false;
      } catch {
        return false;
      }
    }, 2000, "dropped session entered grace");

    const second = await joinOnline(USER_A, "JIMMY DLA");
    try {
      await delay(150);
      const snapshot = roomSnapshot(second.roomId);
      assert.equal(snapshot.size, 1, JSON.stringify(snapshot));
      assert.equal(snapshot.connectedCount, 1);
      assert.equal(snapshot.players[0]?.sessionId, second.sessionId);
      assert.equal(snapshot.players[0]?.connected, true);
    } finally {
      await safeLeave(second);
      await delay(40);
    }
  });
});
