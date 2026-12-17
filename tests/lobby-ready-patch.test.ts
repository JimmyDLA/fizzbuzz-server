import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientState } from "@colyseus/core";
import { Decoder, type DataChange } from "@colyseus/schema";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { LobbyState, Player } from "../src/rooms/schema/LobbyState";

interface PatchClient {
  sessionId: string;
  state: number;
  patches: Uint8Array[];
  send(): void;
  raw(bytes: Uint8Array): void;
  enqueueRaw(): void;
}

function bootRoom(livePatches = false): LobbyRoom {
  const room = new LobbyRoom();
  // MatchMaker calls this before onCreate. Without it the room never attaches
  // a schema encoder, and broadcastPatch cannot produce a state patch.
  if (livePatches) {
    (room as unknown as { __init(): void }).__init();
  }
  room.onCreate({});
  return room;
}

function shutdown(room: LobbyRoom): void {
  const internal = room as unknown as {
    _listing?: { roomId?: string };
    _events: { emit(event: string): void };
    _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
  };
  // Skip the matchmaker remove. Emitting dispose still stops the patch interval.
  if (internal._listing) internal._listing.roomId = undefined;
  if (internal._autoDisposeTimeout) {
    clearTimeout(internal._autoDisposeTimeout);
    internal._autoDisposeTimeout = undefined;
  }
  internal._events.emit("dispose");
}

function addPlayer(room: LobbyRoom, id: string, host = false): PatchClient {
  const player = new Player();
  player.id = id;
  player.name = id;
  player.isHost = host;
  player.isConnected = true;
  player.isReady = false;
  room.state.players.set(id, player);

  const client: PatchClient = {
    sessionId: id,
    state: ClientState.JOINED,
    patches: [],
    send() {},
    raw(bytes) {
      this.patches.push(new Uint8Array(bytes));
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  return client;
}

function seat(count: number, livePatches = false): { room: LobbyRoom; clients: PatchClient[] } {
  const room = bootRoom(livePatches);
  const clients = Array.from({ length: count }, (_, index) => addPlayer(room, `p${index}`, index === 0));
  return { room, clients };
}

function emit(room: LobbyRoom, type: string, client: PatchClient, message?: unknown): void {
  const events = (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents;
  events.emit(type, client, message);
}

function ready(room: LobbyRoom, client: PatchClient, isReady = true): void {
  emit(room, "ready", client, { isReady });
}

interface SerializerWithEncoder {
  encoder: { context: ConstructorParameters<typeof Decoder>[1] };
  getFullState(): Uint8Array;
}

function serializerOf(room: LobbyRoom): SerializerWithEncoder {
  return (room as unknown as { _serializer: SerializerWithEncoder })._serializer;
}

/** Client-side view of the room, caught up to the last flushed patch. */
function catchUp(room: LobbyRoom): { state: LobbyState; decoder: Decoder<LobbyState> } {
  room.broadcastPatch();
  const serializer = serializerOf(room);
  const state = new LobbyState();
  const decoder = new Decoder(state, serializer.encoder.context);
  const full = serializer.getFullState();
  decoder.decode(new Uint8Array(full), { offset: 1 });
  return { state, decoder };
}

function applyPatch(decoder: Decoder<LobbyState>, bytes: Uint8Array): DataChange[] {
  return decoder.decode(bytes, { offset: 1 });
}

function readyById(state: LobbyState): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  state.players.forEach((player, id) => {
    flags[id] = player.isReady;
  });
  return flags;
}

function assertAllReady(state: LobbyState, readyValue: boolean): void {
  state.players.forEach((player, id) => {
    assert.equal(player.isReady, readyValue, `${id} isReady`);
  });
}

describe("lobby ready patch", () => {
  it("the phase-change patch does not clear ready, and players stay ready until the chart check", () => {
    const rooms: LobbyRoom[] = [];
    try {
      for (const size of [2, 4]) {
        const { room, clients } = seat(size, true);
        rooms.push(room);
        const { state, decoder } = catchUp(room);
        assert.equal(state.phase, "lobby");
        assertAllReady(state, false);

        for (const client of clients) client.patches.length = 0;
        for (const client of clients) ready(room, client);

        const phasePatches = clients[0].patches;
        assert.equal(phasePatches.length, 1, `${size} players send one phase patch`);
        const phaseChanges = applyPatch(decoder, phasePatches[0]);
        const clearedInPhasePatch = phaseChanges.filter((change) => (
          change.field === "isReady" && change.value === false
        ));
        assert.deepEqual(
          clearedInPhasePatch.map((change) => change.value),
          [],
          `phase patch set ready=false: ${JSON.stringify(phaseChanges.map((change) => ({
            field: change.field,
            value: change.value,
          })))}`,
        );
        assert.equal(state.phase, "chart");
        assertAllReady(state, true);
        assert.equal(state.readyCount, size);

        // The chart ready check has already cleared server state. That clear is
        // the next patch, not part of the phase change the lobby is still showing.
        assert.equal(room.state.phase, "chart");
        assert.equal(room.state.readyCount, 0);
        room.state.players.forEach((player) => {
          assert.equal(player.isReady, false);
        });

        for (const client of clients) client.patches.length = 0;
        assert.equal(room.broadcastPatch(), true);
        assert.equal(clients[0].patches.length, 1);
        applyPatch(decoder, clients[0].patches[0]);
        assert.equal(state.phase, "chart");
        assertAllReady(state, false);
        assert.equal(state.readyCount, 0);
        assert.deepEqual(readyById(state), Object.fromEntries(clients.map((client) => [client.sessionId, false])));
      }
    } finally {
      for (const room of rooms) shutdown(room);
    }
  });

  it("the next ready check starts everyone not ready", () => {
    for (const size of [2, 4]) {
      const { room, clients } = seat(size);
      for (const client of clients) ready(room, client);

      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.readyCount, 0);
      assert.equal(room.state.connectedCount, size);
      room.state.players.forEach((player) => {
        assert.equal(player.isReady, false);
      });

      ready(room, clients[0]);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.players.get(clients[0].sessionId)?.isReady, true);
      assert.equal(room.state.readyCount, 1);
      room.checkAllReady();
      assert.equal(room.state.phase, "chart");
    }
  });

  it("un-ready before start clears only that player's flag", () => {
    const { room, clients } = seat(2);
    const [ada, bea] = clients;

    ready(room, ada);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.state.players.get(ada.sessionId)?.isReady, true);
    assert.equal(room.state.players.get(bea.sessionId)?.isReady, false);

    ready(room, ada, false);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.state.players.get(ada.sessionId)?.isReady, false);
    assert.equal(room.state.players.get(bea.sessionId)?.isReady, false);
    assert.equal(room.state.readyCount, 0);

    ready(room, bea);
    assert.equal(room.state.phase, "lobby");
    assert.equal(room.state.players.get(ada.sessionId)?.isReady, false);
    assert.equal(room.state.players.get(bea.sessionId)?.isReady, true);
    assert.equal(room.state.readyCount, 1);
  });
});
