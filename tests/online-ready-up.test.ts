import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import {
  COUNTDOWN_CANCELLED_EVENT,
  ONLINE_FULL_ROOM_COUNTDOWN_MS,
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
} from "../src/rooms/OnlineRoom";
import { MAX_ROOM_PLAYERS } from "../src/rooms/connectedPlayers";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import { client as fakeClient } from "./helpers";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  sent: Array<{ type: string; payload: unknown }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
}

interface Broadcast {
  type: string;
  payload: unknown;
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

function bootOnlineRoom(): { room: OnlineRoom; broadcasts: Broadcast[] } {
  const room = new OnlineRoom();
  const broadcasts: Broadcast[] = [];
  room.broadcast = ((type: string, payload?: unknown) => {
    broadcasts.push({ type, payload });
  }) as OnlineRoom["broadcast"];
  void room.onCreate({});
  return { room, broadcasts };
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

function cancelReasons(broadcasts: Broadcast[]): string[] {
  return broadcasts
    .filter((entry) => entry.type === COUNTDOWN_CANCELLED_EVENT)
    .map((entry) => String((entry.payload as { reason?: string }).reason ?? ""));
}

async function leavePlayer(room: OnlineRoom, client: FakeClient): Promise<void> {
  const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
  if (index >= 0) room.clients.splice(index, 1);
  await room.onLeave(client as unknown as Client, 4000);
}

function seatReadyPlayers(room: OnlineRoom, count: number, prefix = "p"): FakeClient[] {
  const clients: FakeClient[] = [];
  for (let index = 1; index <= count; index++) {
    clients.push(addOnlinePlayer(room, `${prefix}${index}`, `Player${index}`));
  }
  for (const client of clients) ready(room, client);
  return clients;
}

describe("online ready-up countdown", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
  });

  it("keeps party rooms on an immediate 2-player start and never sets startsAt", () => {
    const party = new LobbyRoom();
    party.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    party.onCreate({});
    for (const id of ["a", "b"]) {
      const player = new Player();
      player.id = id;
      player.name = id;
      player.isConnected = true;
      party.state.players.set(id, player);
      party.clients.push(fakeClient(id) as unknown as LobbyRoom["clients"][number]);
    }
    party.state.players.get("a")!.isReady = true;
    party.state.players.get("b")!.isReady = true;
    party.checkAllReady();
    assert.equal(party.state.phase, "chart");
    assert.equal(party.state.startsAt, 0);
  });

  it("lets 1 or 2 players ready without starting a countdown", () => {
    const { room } = bootOnlineRoom();
    const first = addOnlinePlayer(room, "p1", "Ada");
    ready(room, first);
    assert.equal(room.state.players.get("p1")?.isReady, true);
    assert.equal(room.state.startsAt, 0);
    assert.equal(room.state.phase, "lobby");

    const second = addOnlinePlayer(room, "p2", "Bea");
    ready(room, second);
    assert.equal(room.state.players.get("p2")?.isReady, true);
    assert.equal(room.state.startsAt, 0);
    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);
  });

  it("starts a 5s countdown when 3 players are all ready, then locks and begins the match", () => {
    const { room } = bootOnlineRoom();
    const before = Date.now();
    seatReadyPlayers(room, 3);
    const after = Date.now();

    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);
    assert.ok(room.state.startsAt >= before + ONLINE_START_COUNTDOWN_MS);
    assert.ok(room.state.startsAt <= after + ONLINE_START_COUNTDOWN_MS);

    advanceClock(room, ONLINE_START_COUNTDOWN_MS - 1);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);

    advanceClock(room, 1);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);
    assert.equal(room.state.startsAt, 0);
  });

  it("cancels a running countdown when a 4th player joins, leaving the first 3 ready", () => {
    const { room, broadcasts } = bootOnlineRoom();
    const seated = seatReadyPlayers(room, 3);
    assert.ok(room.state.startsAt > 0);

    const fourth = addOnlinePlayer(room, "p4", "Dee");
    assert.equal(room.state.players.get("p4")?.isReady, false);
    for (const client of seated) {
      assert.equal(room.state.players.get(client.sessionId)?.isReady, true);
    }
    assert.equal(room.state.startsAt, 0);
    assert.equal(room.state.phase, "lobby");
    assert.deepEqual(cancelReasons(broadcasts), ["A new player joined"]);
    assert.equal(fourth.auth?.displayName, "Dee");

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);
  });

  it("cancels the countdown when a ready player leaves and 2 remain", async () => {
    const { room, broadcasts } = bootOnlineRoom();
    const seated = seatReadyPlayers(room, 3);
    assert.ok(room.state.startsAt > 0);

    await leavePlayer(room, seated[2]);
    assert.equal(room.state.startsAt, 0);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.state.connectedCount, 2);
    assert.deepEqual(cancelReasons(broadcasts), ["Waiting for more players"]);

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "lobby");
  });

  it("starts the countdown when an un-ready player leaves and the remaining 3 are all ready", async () => {
    const { room } = bootOnlineRoom();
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

    await leavePlayer(room, seated[3]);
    assert.equal(room.state.connectedCount, 3);
    assert.ok(room.state.startsAt > 0);
    assert.equal(room.state.phase, "lobby");

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);
  });

  it("cancels the countdown when a player un-readies", () => {
    const { room, broadcasts } = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
    ];
    for (const client of seated) ready(room, client);
    assert.ok(room.state.startsAt > 0);

    ready(room, seated[1], false);
    assert.equal(room.state.startsAt, 0);
    assert.equal(room.state.phase, "lobby");
    assert.deepEqual(cancelReasons(broadcasts), ["Bea is not ready"]);

    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "lobby");
  });

  it("uses the 3s full-room countdown when 12 players are all ready", () => {
    const { room } = bootOnlineRoom();
    const before = Date.now();
    seatReadyPlayers(room, MAX_ROOM_PLAYERS);
    const after = Date.now();

    assert.equal(MAX_ROOM_PLAYERS, 12);
    assert.equal(room.state.connectedCount, 12);
    assert.ok(room.state.startsAt >= before + ONLINE_FULL_ROOM_COUNTDOWN_MS);
    assert.ok(room.state.startsAt <= after + ONLINE_FULL_ROOM_COUNTDOWN_MS);
    assert.ok(room.state.startsAt < before + ONLINE_START_COUNTDOWN_MS);

    advanceClock(room, ONLINE_FULL_ROOM_COUNTDOWN_MS - 1);
    assert.equal(room.state.phase, "lobby");

    advanceClock(room, 1);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);
    assert.equal(room.state.startsAt, 0);
  });

  it("does not let a cancelled countdown fire after un-ready, re-ready, join, and a later all-ready", () => {
    const { room, broadcasts } = bootOnlineRoom();
    const seated = [
      addOnlinePlayer(room, "p1", "Ada"),
      addOnlinePlayer(room, "p2", "Bea"),
      addOnlinePlayer(room, "p3", "Cal"),
    ];
    for (const client of seated) ready(room, client);
    assert.ok(room.state.startsAt > 0);

    advanceClock(room, 1000);
    ready(room, seated[0], false);
    assert.equal(room.state.startsAt, 0);

    ready(room, seated[0], true);
    const secondStartsAt = room.state.startsAt;
    assert.ok(secondStartsAt > 0);

    advanceClock(room, 1000);
    const fourth = addOnlinePlayer(room, "p4", "Dee");
    assert.equal(room.state.startsAt, 0);
    assert.deepEqual(cancelReasons(broadcasts), [
      "Ada is not ready",
      "A new player joined",
    ]);

    ready(room, fourth);
    assert.ok(room.state.startsAt > 0);

    advanceClock(room, ONLINE_START_COUNTDOWN_MS - 1);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.locked, false);

    advanceClock(room, 1);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);
  });

  it("keeps the room locked after the match starts so a later join cannot land", () => {
    const { room } = bootOnlineRoom();
    seatReadyPlayers(room, 3);
    advanceClock(room, ONLINE_START_COUNTDOWN_MS);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.locked, true);

    room.state.players.get("p3")!.isConnected = false;
    assert.equal(room.locked, true);
    assert.equal(room.state.phase, "chart");
  });
});
