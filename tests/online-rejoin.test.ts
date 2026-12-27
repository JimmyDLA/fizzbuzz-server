import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";
import { leaveConsented } from "./helpers";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

class OnlineTestRoom extends LobbyRoom {
  protected isOnlineRoom(): boolean {
    return true;
  }
}

interface OnlineClient {
  sessionId: string;
  auth: { userId: string; displayName: string };
  send(): void;
}

function onlineClient(sessionId: string, userId: string, displayName: string): Client {
  const fake: OnlineClient = {
    sessionId,
    auth: { userId, displayName },
    send() { /* acks */ },
  };
  return fake as unknown as Client;
}

function bootOnline(): OnlineTestRoom {
  const room = new OnlineTestRoom();
  room.onCreate({});
  return room;
}

function bootParty(): LobbyRoom {
  const room = new LobbyRoom();
  room.onCreate({});
  return room;
}

function joinOnline(
  room: OnlineTestRoom,
  sessionId: string,
  userId: string,
  displayName: string,
  typedName?: string,
): Player {
  const client = onlineClient(sessionId, userId, displayName);
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  room.onJoin(client, { name: typedName ?? displayName, userId: "client-supplied-id" });
  const player = room.state.players.get(sessionId);
  assert.ok(player, `missing online player ${sessionId}`);
  return player;
}

function joinParty(room: LobbyRoom, sessionId: string, name: string): Player {
  const client = { sessionId, send() { /* acks */ } } as unknown as Client;
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  room.onJoin(client, { name });
  const player = room.state.players.get(sessionId);
  assert.ok(player, `missing party player ${sessionId}`);
  return player;
}

function hand(player: Player): string[] {
  return player.cards.toArray();
}

function giveCards(player: Player, cards: string[]): void {
  for (const card of cards) player.cards.push(card);
}

function cacheOf(room: LobbyRoom): Map<string, { score: number; drinks: number; cards: string[]; userId?: string }> {
  return (room as unknown as {
    disconnectedPlayersCache: Map<string, { score: number; drinks: number; cards: string[]; userId?: string }>;
  }).disconnectedPlayersCache;
}

describe("online rooms rejoin by verified userId", () => {
  it("keeps seat, score, drinks, and specialty cards when the same userId rejoins mid-match", async () => {
    const room = bootOnline();
    const ada = joinOnline(room, "ada-1", USER_A, "Ada", "TypedAda");
    joinOnline(room, "bea-1", USER_B, "Bea");
    room.state.phase = "playing";
    ada.score = 14;
    ada.drinks = 3;
    giveCards(ada, ["SHIELD", "TURBO"]);
    ada.isConnected = false;

    const restored = joinOnline(room, "ada-2", USER_A, "Ada Prime", "SomeoneElse");
    assert.equal(room.state.players.has("ada-1"), false);
    assert.equal(room.state.players.has("ada-2"), true);
    assert.equal(room.state.players.has("bea-1"), true);
    assert.equal(restored.userId, USER_A);
    assert.equal(restored.name, "Ada Prime");
    assert.equal(restored.score, 14);
    assert.equal(restored.drinks, 3);
    assert.deepEqual(hand(restored), ["SHIELD", "TURBO"]);
    assert.equal(room.state.players.get("bea-1")?.score, 0);
  });

  it("restores the cached seat after a consented leave even when the display name changed", async () => {
    const room = bootOnline();
    const ada = joinOnline(room, "ada-1", USER_A, "Ada");
    room.state.phase = "playing";
    ada.score = 9;
    ada.drinks = 2;
    giveCards(ada, ["WILD CARD"]);

    await leaveConsented(room, "ada-1");
    assert.equal(room.state.players.has("ada-1"), false);
    assert.equal(cacheOf(room).has(USER_A), true);
    assert.equal(cacheOf(room).has("ada"), false);

    const restored = joinOnline(room, "ada-2", USER_A, "Renamed Ada");
    assert.equal(restored.score, 9);
    assert.equal(restored.drinks, 2);
    assert.deepEqual(hand(restored), ["WILD CARD"]);
    assert.equal(restored.name, "Renamed Ada");
    assert.equal(cacheOf(room).has(USER_A), false);
  });

  it("does not give a different userId the connected player's seat when display names match", () => {
    const room = bootOnline();
    const ada = joinOnline(room, "ada-1", USER_A, "Ada");
    ada.score = 11;
    ada.drinks = 4;
    giveCards(ada, ["SHIELD"]);

    const other = joinOnline(room, "bea-1", USER_B, "Ada");
    assert.equal(room.state.players.has("ada-1"), true);
    assert.equal(room.state.players.get("ada-1")?.score, 11);
    assert.equal(room.state.players.get("ada-1")?.drinks, 4);
    assert.deepEqual(hand(room.state.players.get("ada-1")!), ["SHIELD"]);
    assert.equal(other.userId, USER_B);
    assert.equal(other.score, 0);
    assert.equal(other.drinks, 0);
    assert.deepEqual(hand(other), []);
    assert.equal(room.state.players.size, 2);
  });

  it("does not give a different userId a disconnected seat or cached stats when display names match", async () => {
    const room = bootOnline();
    const ada = joinOnline(room, "ada-1", USER_A, "Ada");
    room.state.phase = "playing";
    ada.score = 18;
    ada.drinks = 5;
    giveCards(ada, ["DOUBLE POINTS", "RESPIN"]);
    ada.isConnected = false;

    const impostor = joinOnline(room, "bea-1", USER_B, "Ada");
    assert.equal(room.state.players.has("ada-1"), true);
    assert.equal(room.state.players.get("ada-1")?.score, 18);
    assert.equal(room.state.players.get("ada-1")?.drinks, 5);
    assert.deepEqual(hand(room.state.players.get("ada-1")!), ["DOUBLE POINTS", "RESPIN"]);
    assert.equal(impostor.score, 0);
    assert.equal(impostor.drinks, 0);
    assert.deepEqual(hand(impostor), []);

    await leaveConsented(room, "ada-1");
    assert.equal(cacheOf(room).has(USER_A), true);

    const secondImpostor = joinOnline(room, "bea-2", USER_B, "Ada");
    assert.equal(secondImpostor.score, 0);
    assert.equal(secondImpostor.drinks, 0);
    assert.deepEqual(hand(secondImpostor), []);
    assert.equal(cacheOf(room).get(USER_A)?.score, 18);
    assert.deepEqual(cacheOf(room).get(USER_A)?.cards, ["DOUBLE POINTS", "RESPIN"]);
  });

  it("lets a different account share a display name at onAuth", () => {
    const room = bootOnline();
    joinOnline(room, "ada-1", USER_A, "Ada");
    const allowed = room.onAuth(
      onlineClient("bea-1", USER_B, "Ada"),
      { name: "Ada" },
      { headers: new Headers() },
    );
    assert.equal(allowed, true);
  });
});

describe("party rooms still rejoin by typed name", () => {
  it("restores score, drinks, and cards when the same typed name rejoins", async () => {
    const room = bootParty();
    const ada = joinParty(room, "ada-1", "Ada");
    joinParty(room, "bea-1", "Bea");
    room.state.phase = "playing";
    ada.score = 7;
    ada.drinks = 1;
    giveCards(ada, ["SHIELD"]);

    await leaveConsented(room, "ada-1");
    assert.equal(cacheOf(room).has("ada"), true);
    assert.equal(cacheOf(room).has(USER_A), false);

    const restored = joinParty(room, "ada-2", "ada");
    assert.equal(restored.score, 7);
    assert.equal(restored.drinks, 1);
    assert.deepEqual(hand(restored), ["SHIELD"]);
    assert.equal(restored.userId, "");
    assert.equal(cacheOf(room).has("ada"), false);
  });

  it("still treats a disconnected party seat as the same player by name", () => {
    const room = bootParty();
    const ada = joinParty(room, "ada-1", "Ada");
    ada.score = 6;
    ada.drinks = 2;
    giveCards(ada, ["TURBO"]);
    ada.isConnected = false;

    const restored = joinParty(room, "ada-2", "Ada");
    assert.equal(room.state.players.has("ada-1"), false);
    assert.equal(restored.score, 6);
    assert.equal(restored.drinks, 2);
    assert.deepEqual(hand(restored), ["TURBO"]);
  });
});
