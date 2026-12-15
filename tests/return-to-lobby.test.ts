import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientState, type Client } from "@colyseus/core";
import { Decoder, type DataChange } from "@colyseus/schema";
import { SimonSays } from "../src/games/SimonSays";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { GAME_OVER_EVENT, RETURN_TO_LOBBY_MESSAGE, SET_ROUNDS_MESSAGE } from "../src/rooms/matchLength";
import { DrinkChain, LobbyState, Player } from "../src/rooms/schema/LobbyState";
import { enableDevTools, leaveConsented } from "./helpers";

interface FakeClient {
  sessionId: string;
  sent: Array<{ type: string; payload: unknown }>;
  send(type: string, payload: unknown): void;
  enqueueRaw(): void;
  reconnectionToken?: string;
}

interface PatchClient extends FakeClient {
  state: number;
  patches: Uint8Array[];
  raw(bytes: Uint8Array): void;
}

interface RoomInternals {
  matchOver: boolean;
  bettingLocked: boolean;
  bettingSettled: boolean;
  bettingPlayerIds: string[];
  bettingStakes: Map<string, number>;
  forcedBettingRounds: Set<number>;
  activeGame: unknown;
  graceSessionIds: Set<string>;
  disconnectedPlayersCache: Map<string, { score: number; cards: string[] }>;
  pendingDiscardTimers: Map<string, unknown>;
  cardAcquiredAt: Map<string, number[]>;
  shieldHoldTimer: ReturnType<typeof setTimeout> | null;
  _reconnections: Record<string, [string, { reject: (reason?: unknown) => void }]>;
  _reservedSeats: Record<string, unknown>;
  _reservedSeatTimeouts: Record<string, ReturnType<typeof setTimeout>>;
  _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
  _listing?: { roomId?: string };
  _events: { emit(event: string): void };
}

function internals(room: LobbyRoom): RoomInternals {
  return room as unknown as RoomInternals;
}

function bootRoom(livePatches = false): LobbyRoom {
  const room = new LobbyRoom();
  if (livePatches) {
    (room as unknown as { __init(): void }).__init();
  }
  room.onCreate({});
  return room;
}

function shutdown(room: LobbyRoom): void {
  const roomInternals = internals(room);
  for (const timer of Object.values(roomInternals._reservedSeatTimeouts ?? {})) clearTimeout(timer);
  if (roomInternals._autoDisposeTimeout) clearTimeout(roomInternals._autoDisposeTimeout);
  for (const entry of Object.values(roomInternals._reconnections ?? {})) {
    try { entry[1].reject(false); } catch { /* already settled */ }
  }
  if (room.gameLoopInterval) {
    clearInterval(room.gameLoopInterval);
    room.gameLoopInterval = null;
  }
  if (roomInternals._listing) roomInternals._listing.roomId = undefined;
  roomInternals._events.emit("dispose");
}

function addPlayer(room: LobbyRoom, id: string, host = false, livePatches = false): FakeClient {
  const player = new Player();
  player.id = id;
  player.name = id;
  player.isHost = host;
  player.isConnected = true;
  player.isReady = false;
  room.state.players.set(id, player);

  const client: FakeClient | PatchClient = livePatches
    ? {
      sessionId: id,
      state: ClientState.JOINED,
      sent: [],
      patches: [],
      send() {},
      raw(bytes: Uint8Array) {
        (this as PatchClient).patches.push(new Uint8Array(bytes));
      },
      enqueueRaw() {},
    }
    : {
      sessionId: id,
      sent: [],
      send(type: string, payload: unknown) {
        this.sent.push({ type, payload });
      },
      enqueueRaw() {},
    };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  return client;
}

function seat(ids: string[], livePatches = false): { room: LobbyRoom; clients: FakeClient[] } {
  const room = bootRoom(livePatches);
  const clients = ids.map((id, index) => addPlayer(room, id, index === 0, livePatches));
  return { room, clients };
}

function emit(room: LobbyRoom, type: string, client: FakeClient, message?: unknown): void {
  const events = (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents;
  events.emit(type, client, message);
}

function ready(room: LobbyRoom, client: FakeClient, isReady = true): void {
  emit(room, "ready", client, { isReady });
}

function detach(room: LobbyRoom, sessionId: string): void {
  const client = room.clients.find((entry) => entry.sessionId === sessionId);
  if (client) room.clients.delete(client);
}

/** Resolution of the final round. The room stays open on gameover. */
function reachGameOver(room: LobbyRoom, clients: FakeClient[]): void {
  room.state.phase = "resolution";
  room.state.roundCount = room.state.totalRounds;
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

function beginGrace(room: LobbyRoom, client: FakeClient): Promise<unknown> {
  client.reconnectionToken = `${client.sessionId}-grace`;
  return room.onLeave(client as unknown as Client, 1006);
}

/** Goes through onJoin, so host selection uses real join order. */
function joinPlayer(room: LobbyRoom, id: string): FakeClient {
  const client: FakeClient = {
    sessionId: id,
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  room.onJoin(client as unknown as Client, { name: id });
  return client;
}

function returnToLobby(room: LobbyRoom, client: FakeClient, payload?: unknown): void {
  emit(room, RETURN_TO_LOBBY_MESSAGE, client, payload);
}

function activeDelayed(room: LobbyRoom): number {
  const delayed = (room.clock as unknown as { delayed: Array<{ active: boolean }> }).delayed;
  return delayed.filter((entry) => entry.active).length;
}

interface SerializerWithEncoder {
  encoder: { context: ConstructorParameters<typeof Decoder>[1] };
  getFullState(): Uint8Array;
}

function catchUp(room: LobbyRoom): { state: LobbyState; decoder: Decoder<LobbyState> } {
  room.broadcastPatch();
  const serializer = (room as unknown as { _serializer: SerializerWithEncoder })._serializer;
  const state = new LobbyState();
  const decoder = new Decoder(state, serializer.encoder.context);
  decoder.decode(new Uint8Array(serializer.getFullState()), { offset: 1 });
  return { state, decoder };
}

function applyPatch(decoder: Decoder<LobbyState>, bytes: Uint8Array): DataChange[] {
  return decoder.decode(bytes, { offset: 1 });
}

describe("return to lobby", { concurrency: 1 }, () => {
  it("ignores return_to_lobby outside Game Over", () => {
    const { room, clients } = seat(["ada", "bea"]);
    try {
      const ada = room.state.players.get("ada");
      assert.ok(ada);
      ada.score = 7;
      ada.cards.push("SHIELD");
      for (const phase of ["lobby", "chart", "wheel", "countdown", "playing", "resolution"]) {
        room.state.phase = phase;
        returnToLobby(room, clients[0], {});
        returnToLobby(room, clients[1]);
        assert.equal(room.state.phase, phase);
        assert.equal(ada.score, 7);
        assert.deepEqual(ada.cards.toArray(), ["SHIELD"]);
        assert.equal(clients[0].sent.length, 0);
        assert.equal(clients[1].sent.length, 0);
      }
    } finally {
      shutdown(room);
    }
  });

  it("resets the match, keeps the host and the room, and drops players who are gone", async () => {
    enableDevTools();
    const { room, clients } = seat(["ada", "bea", "cal"]);
    const [adaClient, beaClient] = clients;
    const roomId = room.roomId;
    room.state.totalRounds = 20;
    try {
      const cal = room.state.players.get("cal");
      assert.ok(cal);
      cal.score = 40;
      cal.drinks = 4;
      cal.cards.push("SHIELD");
      detach(room, "cal");
      await leaveConsented(room, "cal");
      assert.equal(room.state.players.has("cal"), false);
      assert.equal(internals(room).disconnectedPlayersCache.get("cal")?.score, 40);

      reachGameOver(room, [adaClient, beaClient]);
      assert.equal(room.state.phase, "gameover");
      assert.equal(internals(room).matchOver, true);
      assert.equal(room.state.podium.length > 0, true);

      emit(room, "dev_award_card", adaClient, { targetPlayerId: "bea", cardId: "TURBO" });
      emit(room, "dev_award_card", adaClient, { targetPlayerId: "bea", cardId: "RESPIN" });
      emit(room, "dev_award_card", adaClient, { targetPlayerId: "bea", cardId: "WILD CARD" });
      const bea = room.state.players.get("bea");
      assert.ok(bea);
      assert.equal(bea.pendingDiscard, true);
      assert.equal(bea.cards.length, 3);
      assert.equal(activeDelayed(room) > 0, true);

      const ada = room.state.players.get("ada");
      assert.ok(ada);
      ada.score = 18;
      ada.drinks = 3;
      ada.gameScore = 6;
      ada.gameData = JSON.stringify({ phase: "input", sequence: [1, 2] });
      ada.cards.push("DOUBLE POINTS");
      ada.earnedRounds.push(4);
      ada.activeEffects = JSON.stringify({ turbo: true });
      ada.betWager = 3;
      ada.betPayout = 5;
      ada.betNet = 2;
      ada.betRank = 1;
      ada.isReady = true;
      bea.isReady = true;
      room.state.roundCount = 20;
      room.state.isBettingRound = true;
      room.state.bettingPot = 9;
      room.state.bettingRefunded = true;
      room.state.wheelLanded = true;
      room.state.currentGameType = "BR";
      room.state.currentCategory = "Simon Says";
      room.state.timer = 4;
      room.state.lastWinners.push("ada");
      room.state.lastLosers.push("bea");
      room.state.lastGameResult = JSON.stringify({ type: "leaderboard" });
      room.state.selectedPlayers.push("ada", "bea");
      const chain = new DrinkChain();
      chain.id = "bea";
      chain.holderId = "bea";
      chain.drinks = 2;
      chain.drinksToPass = 2;
      room.state.drinkChains.set("bea", chain);
      internals(room).bettingLocked = true;
      internals(room).bettingSettled = true;
      internals(room).bettingPlayerIds = ["ada"];
      internals(room).bettingStakes.set("ada", 3);
      internals(room).forcedBettingRounds.add(1);
      room.activeGame = new SimonSays();
      let ticks = 0;
      room.gameLoopInterval = setInterval(() => { ticks += 1; }, 50);
      internals(room).shieldHoldTimer = setTimeout(() => { ticks += 100; }, 30);

      const repliesBefore = beaClient.sent.length;
      returnToLobby(room, beaClient, { source: "home" });
      assert.equal(room.state.phase, "gameover");
      assert.equal(ada.score, 18);
      assert.equal(beaClient.sent.length, repliesBefore);

      returnToLobby(room, adaClient, { source: "home" });

      assert.equal(room.state.phase, "lobby");
      assert.equal(room.roomId, roomId);
      assert.equal(room.state.totalRounds, 20);
      assert.equal(internals(room).matchOver, false);
      assert.equal(room.state.players.get("ada")?.isHost, true);
      assert.equal(room.state.players.get("bea")?.isHost, false);
      assert.equal(room.state.players.get("ada")?.name, "ada");
      assert.equal(room.state.players.get("bea")?.name, "bea");
      assert.equal(room.state.players.get("ada")?.isConnected, true);
      assert.equal(room.state.players.get("bea")?.isConnected, true);
      assert.deepEqual([...room.state.players.keys()], ["ada", "bea"]);

      for (const id of ["ada", "bea"]) {
        const player = room.state.players.get(id);
        assert.ok(player);
        assert.equal(player.isReady, false, id);
        assert.equal(player.score, 0, id);
        assert.equal(player.drinks, 0, id);
        assert.equal(player.gameScore, 0, id);
        assert.equal(player.gameData, "", id);
        assert.equal(player.cards.length, 0, id);
        assert.equal(player.earnedRounds.length, 0, id);
        assert.equal(player.activeEffects, "", id);
        assert.equal(player.betWager, 0, id);
        assert.equal(player.betPayout, 0, id);
        assert.equal(player.betNet, 0, id);
        assert.equal(player.betRank, 0, id);
        assert.equal(player.pendingDiscard, false, id);
        assert.equal(player.pendingDiscardDeadline, 0, id);
      }
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(room.state.bettingPot, 0);
      assert.equal(room.state.bettingRefunded, false);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(room.state.currentGameType, "");
      assert.equal(room.state.currentCategory, "");
      assert.equal(room.state.timer, 0);
      assert.equal(room.state.selectedPlayers.length, 0);
      assert.equal(room.state.lastWinners.length, 0);
      assert.equal(room.state.lastLosers.length, 0);
      assert.equal(room.state.lastGameResult, "");
      assert.equal(room.state.drinkChains.size, 0);
      assert.equal(room.state.podium.length, 0);
      assert.equal(room.state.standings.length, 0);
      assert.equal(room.state.hostPlayerId, "");
      assert.equal(room.state.readyCount, 0);
      assert.equal(room.state.connectedCount, 2);
      assert.equal(room.activeGame, null);
      assert.equal(room.gameLoopInterval, null);
      assert.equal(ticks, 0);
      assert.equal(internals(room).shieldHoldTimer, null);
      assert.equal(internals(room).bettingLocked, false);
      assert.equal(internals(room).bettingSettled, false);
      assert.deepEqual(internals(room).bettingPlayerIds, []);
      assert.equal(internals(room).bettingStakes.size, 0);
      assert.equal(internals(room).forcedBettingRounds.size, 0);
      assert.equal(internals(room).pendingDiscardTimers.size, 0);
      assert.equal(internals(room).cardAcquiredAt.size, 0);
      assert.equal(activeDelayed(room), 0);
      assert.equal(internals(room).disconnectedPlayersCache.size, 0);

      const rejoiner: FakeClient = {
        sessionId: "cal2",
        sent: [],
        send() {},
        enqueueRaw() {},
      };
      room.clients.push(rejoiner as unknown as LobbyRoom["clients"][number]);
      room.onJoin(rejoiner as unknown as Client, { name: "cal" });
      const restored = room.state.players.get("cal2");
      assert.ok(restored);
      assert.equal(restored.score, 0);
      assert.equal(restored.drinks, 0);
      assert.equal(restored.cards.length, 0);
      assert.equal(room.state.players.get("ada")?.isHost, true);

      // A second press is a no-op. The new lobby can change the length.
      restored.score = 4;
      returnToLobby(room, adaClient);
      assert.equal(room.state.phase, "lobby");
      assert.equal(restored.score, 4);
      emit(room, SET_ROUNDS_MESSAGE, adaClient, { rounds: 30 });
      assert.equal(room.state.totalRounds, 30);
      emit(room, SET_ROUNDS_MESSAGE, beaClient, { rounds: 40 });
      assert.equal(room.state.totalRounds, 30);
    } finally {
      shutdown(room);
    }
  });

  it("cancels a reconnect grace seat instead of leaving it in the next lobby", async () => {
    const { room, clients } = seat(["ada", "bea", "cal"]);
    const pending = beginGrace(room, clients[2]);
    try {
      assert.equal(room.state.players.get("cal")?.isConnected, false);
      assert.equal(room.state.players.has("cal"), true);
      reachGameOver(room, clients);
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.has("cal"), true);
      assert.equal(room.state.podium.some((entry) => entry.playerId === "cal"), true);

      returnToLobby(room, clients[2]);
      returnToLobby(room, clients[1], {});
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.has("cal"), true);
      assert.equal(clients[1].sent.length, 0);

      returnToLobby(room, clients[0], {});
      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.players.has("cal"), false);
      assert.equal(room.state.players.get("ada")?.isHost, true);
      assert.equal(room.state.players.get("bea")?.isHost, false);
      assert.equal(room.state.podium.length, 0);
      assert.equal(room.state.standings.length, 0);
      assert.equal(room.state.hostPlayerId, "");
      assert.equal(internals(room).graceSessionIds.has("cal"), false);

      await Promise.race([
        pending,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("grace reconnection was not cancelled")), 1000);
          pending.finally(() => clearTimeout(timer));
        }),
      ]);
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(room.state.players.has("cal"), false);
      assert.equal(internals(room).disconnectedPlayersCache.has("cal"), false);
      assert.deepEqual(Object.keys(internals(room)._reconnections), []);
      assert.equal(internals(room)._reservedSeats.cal, undefined);
      assert.equal(internals(room)._reservedSeatTimeouts.cal, undefined);
      assert.equal(room.state.players.get("ada")?.isHost, true);
    } finally {
      shutdown(room);
    }
  });

  it("accepts return_to_lobby from the host and ignores every other player", () => {
    const { room, clients } = seat(["ada", "bea", "cal"]);
    try {
      reachGameOver(room, clients);
      const ada = room.state.players.get("ada");
      assert.ok(ada);
      ada.score = 8;

      returnToLobby(room, clients[1], {});
      returnToLobby(room, clients[2]);
      assert.equal(room.state.phase, "gameover");
      assert.equal(ada.score, 8);
      assert.equal(ada.isHost, true);
      assert.equal(clients[1].sent.length, 0);
      assert.equal(clients[2].sent.length, 0);

      returnToLobby(room, clients[0], { source: "home" });
      assert.equal(room.state.phase, "lobby");
      assert.equal(ada.score, 0);
      assert.equal(ada.isHost, true);
      assert.equal(room.state.players.get("bea")?.isHost, false);
    } finally {
      shutdown(room);
    }
  });

  it("promotes the earliest remaining player when the host has left before Game Over", async () => {
    const room = bootRoom();
    const ada = joinPlayer(room, "ada");
    const bea = joinPlayer(room, "bea");
    const cal = joinPlayer(room, "cal");
    const pending = beginGrace(room, ada);
    try {
      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.players.get("ada")?.isHost, false);
      assert.equal(room.state.players.get("ada")?.isConnected, false);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(room.state.players.get("cal")?.isHost, false);

      reachGameOver(room, [ada, bea, cal]);
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(room.state.players.get("ada")?.isHost, false);
      assert.equal(room.state.players.has("ada"), true);

      const beaPlayer = room.state.players.get("bea");
      assert.ok(beaPlayer);
      beaPlayer.score = 6;
      returnToLobby(room, cal);
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.get("bea")?.score, 6);
      assert.equal(room.state.players.has("ada"), true);
      assert.equal(cal.sent.length, 0);

      returnToLobby(room, bea);
      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.players.has("ada"), false);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(room.state.players.get("cal")?.isHost, false);
      assert.equal(room.state.players.get("bea")?.score, 0);

      await Promise.race([
        pending,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("grace reconnection was not cancelled")), 1000);
          pending.finally(() => clearTimeout(timer));
        }),
      ]);
      await Promise.resolve();
      assert.equal(room.state.players.has("ada"), false);
      assert.equal(internals(room).disconnectedPlayersCache.has("ada"), false);
    } finally {
      shutdown(room);
    }
  });

  it("drops a player who leaves on the Game Over screen and keeps a connected host", async () => {
    const { room, clients } = seat(["ada", "bea", "cal"]);
    try {
      reachGameOver(room, clients);
      assert.equal(room.state.players.get("ada")?.isHost, true);
      assert.equal(room.state.hostPlayerId, "ada");
      detach(room, "ada");
      await room.onLeave(clients[0] as unknown as Client, 1006);
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.has("ada"), true);
      assert.equal(room.state.players.get("ada")?.isConnected, false);
      assert.equal(room.state.players.get("ada")?.isHost, false);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(room.state.players.get("cal")?.isHost, false);
      assert.equal(room.state.hostPlayerId, "bea");
      assert.ok(room.state.standings.some((row) => row.sessionId === "ada"));

      returnToLobby(room, clients[2]);
      assert.equal(room.state.phase, "gameover");
      assert.equal(room.state.players.has("ada"), true);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(clients[2].sent.length, 0);

      returnToLobby(room, clients[1]);
      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.players.has("ada"), false);
      assert.equal(room.state.players.get("bea")?.isHost, true);
      assert.equal(room.state.players.get("cal")?.isHost, false);
      assert.deepEqual([...room.state.players.keys()].sort(), ["bea", "cal"]);
    } finally {
      shutdown(room);
    }
  });

  it("starts a second game the same way a fresh room does", () => {
    enableDevTools();
    const { room, clients } = seat(["ada", "bea"]);
    try {
      emit(room, "dev_force_betting", clients[0]);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(internals(room).forcedBettingRounds.has(1), true);

      reachGameOver(room, clients);
      const ada = room.state.players.get("ada");
      const bea = room.state.players.get("bea");
      assert.ok(ada && bea);
      ada.score = 11;
      bea.score = 6;
      internals(room).bettingLocked = true;
      internals(room).bettingStakes.set("ada", 3);
      returnToLobby(room, clients[1]);
      assert.equal(room.state.phase, "gameover");
      assert.equal(ada.score, 11);
      returnToLobby(room, clients[0]);

      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(ada.score, 0);
      assert.equal(bea.score, 0);
      assert.equal(ada.isHost, true);
      assert.equal(internals(room).matchOver, false);
      assert.equal(internals(room).bettingLocked, false);
      assert.equal(internals(room).forcedBettingRounds.size, 0);

      ready(room, clients[0]);
      ready(room, clients[1]);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(ada.isReady, false);
      assert.equal(bea.isReady, false);

      ready(room, clients[0]);
      ready(room, clients[1]);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(room.state.currentGameType.length > 0, true);

      room.startResolutionPhase();
      assert.equal(room.state.phase, "resolution");
      assert.equal(room.state.roundCount, 1);
      ready(room, clients[0]);
      ready(room, clients[1]);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.roundCount, 1);

      for (let round = 1; round < 4; round += 1) {
        ready(room, clients[0]);
        ready(room, clients[1]);
        assert.equal(room.state.phase, "wheel");
        assert.equal(room.state.isBettingRound, false);
        room.startResolutionPhase();
        ready(room, clients[0]);
        ready(room, clients[1]);
        assert.equal(room.state.phase, "chart");
        assert.equal(room.state.roundCount, round + 1);
      }

      ada.score = 5;
      bea.score = 1;
      ready(room, clients[0]);
      ready(room, clients[1]);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.roundCount, 4);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.bettingPot, 4);
      assert.equal(ada.score, 2);
      assert.equal(ada.betWager, 3);
      assert.equal(ada.betNet, -3);
      assert.equal(bea.score, 0);
      assert.equal(bea.betWager, 1);
      assert.equal(bea.betNet, -1);
      assert.notEqual(room.state.phase, "gameover");
    } finally {
      shutdown(room);
    }
  });

  it("keeps both clients through game over, then a second game has fresh standings", async () => {
    const { room, clients } = seat(["ada", "bea"]);
    const events: Array<{ type: string; payload: unknown }> = [];
    const broadcast = room.broadcast.bind(room);
    room.broadcast = ((type: string, payload?: unknown) => {
      events.push({ type, payload });
      return broadcast(type, payload);
    }) as LobbyRoom["broadcast"];
    let disconnects = 0;
    room.disconnect = (() => {
      disconnects += 1;
      return Promise.resolve();
    }) as LobbyRoom["disconnect"];
    try {
      const ada = room.state.players.get("ada");
      const bea = room.state.players.get("bea");
      assert.ok(ada && bea);
      ada.score = 9;
      bea.score = 4;
      reachGameOver(room, clients);

      assert.equal(room.state.phase, "gameover");
      assert.equal(disconnects, 0);
      assert.equal(room.clients.length, 2);
      assert.equal(ada.isConnected, true);
      assert.equal(bea.isConnected, true);
      assert.equal(internals(room)._autoDisposeTimeout, undefined);
      assert.equal(room.state.hostPlayerId, "ada");
      assert.deepEqual(room.state.standings.toArray().map((row) => ({
        sessionId: row.sessionId,
        points: row.points,
        place: row.place,
        tied: row.tied,
      })), [
        { sessionId: "ada", points: 9, place: 1, tied: false },
        { sessionId: "bea", points: 4, place: 2, tied: false },
      ]);
      assert.deepEqual(room.state.podium.toArray().map((seat) => ({
        playerId: seat.playerId,
        score: seat.score,
        place: seat.place,
      })), [
        { playerId: "ada", score: 9, place: 1 },
        { playerId: "bea", score: 4, place: 2 },
      ]);
      const firstOver = events.filter((entry) => entry.type === GAME_OVER_EVENT);
      assert.equal(firstOver.length, 1);
      const firstPayload = firstOver[0].payload as {
        standings: Array<{ sessionId: string; points: number; place: number }>;
        podium: Array<{ playerId: string; score: number; place: number }>;
        hostPlayerId: string;
      };
      assert.equal(firstPayload.hostPlayerId, "ada");
      assert.deepEqual(firstPayload.standings.map((row) => row.sessionId), ["ada", "bea"]);
      assert.deepEqual(firstPayload.podium.map((seat) => seat.playerId), ["ada", "bea"]);

      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(room.state.phase, "gameover");
      assert.equal(disconnects, 0);
      assert.equal(room.clients.length, 2);
      assert.equal(internals(room)._autoDisposeTimeout, undefined);

      returnToLobby(room, clients[0]);
      assert.equal(room.state.phase, "lobby");
      assert.equal(room.state.standings.length, 0);
      assert.equal(room.state.podium.length, 0);
      assert.equal(room.state.hostPlayerId, "");
      assert.equal(room.clients.length, 2);

      ada.score = 1;
      bea.score = 7;
      reachGameOver(room, clients);
      assert.equal(room.state.phase, "gameover");
      assert.equal(disconnects, 0);
      assert.equal(room.clients.length, 2);
      assert.deepEqual(room.state.standings.toArray().map((row) => ({
        sessionId: row.sessionId,
        points: row.points,
        place: row.place,
        tied: row.tied,
      })), [
        { sessionId: "bea", points: 7, place: 1, tied: false },
        { sessionId: "ada", points: 1, place: 2, tied: false },
      ]);
      assert.deepEqual(room.state.podium.toArray().map((seat) => seat.playerId), ["bea", "ada"]);
      assert.equal(room.state.hostPlayerId, "ada");
      const secondOver = events.filter((entry) => entry.type === GAME_OVER_EVENT);
      assert.equal(secondOver.length, 2);
      const secondPayload = secondOver[1].payload as {
        standings: Array<{ sessionId: string; points: number }>;
        podium: Array<{ playerId: string }>;
        hostPlayerId: string;
      };
      assert.deepEqual(secondPayload.standings.map((row) => row.sessionId), ["bea", "ada"]);
      assert.deepEqual(secondPayload.standings.map((row) => row.points), [7, 1]);
      assert.deepEqual(secondPayload.podium.map((seat) => seat.playerId), ["bea", "ada"]);
      assert.equal(secondPayload.hostPlayerId, room.state.hostPlayerId);
    } finally {
      shutdown(room);
    }
  });

  it("publishes the lobby phase before it clears ready flags", () => {
    const rooms: LobbyRoom[] = [];
    try {
      const { room, clients } = seat(["ada", "bea"], true);
      rooms.push(room);
      reachGameOver(room, clients);
      const { state, decoder } = catchUp(room);
      assert.equal(state.phase, "gameover");

      const ada = room.state.players.get("ada");
      const bea = room.state.players.get("bea");
      assert.ok(ada && bea);
      ada.isReady = true;
      bea.isReady = true;
      ada.score = 9;
      room.state.wheelLanded = true;
      for (const client of clients) (client as PatchClient).patches.length = 0;

      returnToLobby(room, clients[0]);

      const phasePatches = (clients[0] as PatchClient).patches;
      assert.equal(phasePatches.length, 1);
      const phaseChanges = applyPatch(decoder, phasePatches[0]);
      const clearedInPhasePatch = phaseChanges.filter((change) => (
        change.field === "isReady" && change.value === false
      ));
      assert.deepEqual(clearedInPhasePatch, []);
      assert.equal(state.phase, "lobby");
      assert.equal(state.roundCount, 0);
      assert.equal(state.wheelLanded, false);
      assert.equal(state.podium.length, 0);
      assert.equal(state.standings.length, 0);
      assert.equal(state.hostPlayerId, "");
      assert.equal(state.players.get("ada")?.isReady, true);
      assert.equal(state.players.get("bea")?.isReady, true);
      assert.equal(state.players.get("ada")?.score, 0);

      assert.equal(room.state.phase, "lobby");
      assert.equal(ada.isReady, false);
      assert.equal(bea.isReady, false);
      assert.equal(room.state.readyCount, 0);

      for (const client of clients) (client as PatchClient).patches.length = 0;
      assert.equal(room.broadcastPatch(), true);
      applyPatch(decoder, (clients[0] as PatchClient).patches[0]);
      assert.equal(state.phase, "lobby");
      assert.equal(state.players.get("ada")?.isReady, false);
      assert.equal(state.players.get("bea")?.isReady, false);
      assert.equal(state.readyCount, 0);
    } finally {
      for (const room of rooms) shutdown(room);
    }
  });
});
