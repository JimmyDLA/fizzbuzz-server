import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { Decoder, Encoder } from "@colyseus/schema";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { OnlineRoom } from "../src/rooms/OnlineRoom";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import { LobbyState } from "../src/rooms/schema/LobbyState";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  send(): void;
  leave(): void;
  enqueueRaw(): void;
}

function onlineClient(id: string, userId: string, displayName: string): FakeClient {
  return {
    sessionId: id,
    auth: { userId, displayName },
    send() {},
    leave() {},
    enqueueRaw() {},
  };
}

function partyClient(id: string): FakeClient {
  return {
    sessionId: id,
    send() {},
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

function bootPartyRoom(): LobbyRoom {
  const room = new LobbyRoom();
  room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
  room.onCreate({});
  return room;
}

/** Decode a Colyseus snapshot the same way a client reconstructs room state. */
function decodeClientState(source: LobbyState): LobbyState {
  const encoder = new Encoder(source);
  const encoded = encoder.encodeAll();
  const decoded = new LobbyState();
  const decoder = new Decoder(decoded, encoder.context);
  decoder.decode(new Uint8Array(encoded));
  return decoded;
}

describe("Player.userId Colyseus sync", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
  });

  it("syncs OnlineRoom player userId to clients", () => {
    const room = bootOnlineRoom();
    const ada = onlineClient("ada-1", "user-ada-1", "Ada");
    const bea = onlineClient("bea-1", "user-bea-1", "Bea");
    room.onJoin(ada as unknown as Client, { name: "Spoof", userId: "client-supplied-id" });
    room.onJoin(bea as unknown as Client, { name: "Spoof", userId: "client-supplied-id" });

    assert.equal(room.state.players.get("ada-1")?.userId, "user-ada-1");
    assert.equal(room.state.players.get("bea-1")?.userId, "user-bea-1");

    const clientState = decodeClientState(room.state);
    assert.equal(clientState.players.get("ada-1")?.userId, "user-ada-1");
    assert.equal(clientState.players.get("bea-1")?.userId, "user-bea-1");
    assert.equal(clientState.players.get("ada-1")?.toJSON().userId, "user-ada-1");
    assert.equal(clientState.players.get("bea-1")?.toJSON().userId, "user-bea-1");
  });

  it("keeps LobbyRoom party players at an empty userId", () => {
    const room = bootPartyRoom();
    room.onJoin(partyClient("ada-1") as unknown as Client, { name: "Ada", userId: "client-supplied-id" });
    room.onJoin(partyClient("bea-1") as unknown as Client, { name: "Bea", userId: "client-supplied-id" });

    assert.equal(room.state.players.get("ada-1")?.userId, "");
    assert.equal(room.state.players.get("bea-1")?.userId, "");

    const clientState = decodeClientState(room.state);
    assert.equal(clientState.players.get("ada-1")?.userId, "");
    assert.equal(clientState.players.get("bea-1")?.userId, "");
    assert.equal(clientState.players.get("ada-1")?.toJSON().userId, "");
    assert.equal(clientState.players.get("bea-1")?.toJSON().userId, "");
  });
});
