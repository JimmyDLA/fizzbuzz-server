import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Client } from "@colyseus/core";
import { SimonSays, GO_PHASE_MS, simonSaysInputSeconds, simonSaysPlaybackMs } from "../src/games/SimonSays";
import { TappingRace } from "../src/games/TappingRace";
import { LobbyState } from "../src/rooms/schema/LobbyState";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { client, makeState, player } from "./helpers";

/**
 * Watch ends when playback ends, then a fixed GO beat, then the same input
 * window as before. Taps count during GO and input, so the GO beat adds to
 * the answer window. The room clock still ticks once a second; these tests
 * advance the millisecond timers on their own.
 */

function roundState(ids: Array<{ id: string; name: string }>): LobbyState {
  return makeState({
    type: ids.length > 2 ? "BR" : "1v1",
    category: "Simon Says",
    players: ids,
  });
}

function pair(): LobbyState {
  return roundState([
    { id: "a", name: "Ada" },
    { id: "b", name: "Bea" },
  ]);
}

function data(state: LobbyState, id = state.selectedPlayers[0]): any {
  return JSON.parse(player(state, id).gameData);
}

function phase(state: LobbyState): string {
  return data(state).phase;
}

/** One LobbyRoom second: the clock decrements, then the game ticks. */
function lobbySecond(game: { onTick(state: LobbyState): void }, state: LobbyState): void {
  state.timer -= 1;
  game.onTick(state);
}

function openGo(game: SimonSays, state: LobbyState, length: number, round: number): void {
  mock.timers.tick(simonSaysPlaybackMs(length, round));
  assert.equal(phase(state), "go");
}

describe("Simon Says phase timing", () => {
  let game: SimonSays;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    game = new SimonSays();
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("uses playback length and today's input length, with an 800ms GO beat", () => {
    assert.equal(GO_PHASE_MS, 800);
    assert.equal(simonSaysPlaybackMs(1, 1), 1750);
    assert.equal(simonSaysPlaybackMs(2, 2), 2275);
    assert.equal(simonSaysPlaybackMs(3, 3), 2575);
    assert.equal(simonSaysPlaybackMs(6, 6), 2800);
    assert.equal(simonSaysPlaybackMs(10, 10), 4000);
    assert.equal(simonSaysInputSeconds(1), 5);
    assert.equal(simonSaysInputSeconds(3), 5);
    assert.equal(simonSaysInputSeconds(4), 6);
    assert.equal(simonSaysInputSeconds(10), 12);
  });

  it("ends watch when playback ends, holds GO, then starts a full input window", () => {
    const state = pair();
    game.onInit(state);
    const playback = simonSaysPlaybackMs(1, 1);
    const inputSeconds = simonSaysInputSeconds(1);

    assert.equal(phase(state), "watch");
    assert.equal(data(state, "a").phase, data(state, "b").phase);
    mock.timers.tick(playback - 1);
    lobbySecond(game, state);
    assert.equal(phase(state), "watch");

    mock.timers.tick(1);
    assert.equal(phase(state), "go");
    assert.equal(data(state, "b").phase, "go");
    lobbySecond(game, state);
    assert.equal(phase(state), "go");

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(state), "go");
    mock.timers.tick(1);
    assert.equal(phase(state), "input");
    assert.equal(state.timer, inputSeconds);
    assert.equal(data(state).progress.a, 0);
    assert.equal(data(state).progress.b, 0);

    // A room tick in the first second must not eat the countdown.
    lobbySecond(game, state);
    assert.equal(state.timer, inputSeconds);
    assert.equal(phase(state), "input");

    mock.timers.tick(1000);
    assert.equal(state.timer, inputSeconds - 1);
    lobbySecond(game, state);
    assert.equal(state.timer, inputSeconds - 1);

    mock.timers.tick((inputSeconds - 1) * 1000 - 1);
    assert.equal(phase(state), "input");
    assert.equal(state.timer, 1);
    lobbySecond(game, state);
    assert.equal(state.timer, 1);
    assert.equal(phase(state), "input");

    mock.timers.tick(1);
    assert.equal(data(state).isGameOver, true);
    assert.deepEqual(data(state).winners, []);
    assert.equal(state.timer, 0);
  });

  it("does not let three one-second ticks replace the millisecond watch timer", () => {
    const state = pair();
    game.onInit(state);
    for (let i = 0; i < 3; i += 1) lobbySecond(game, state);
    assert.equal(phase(state), "watch");
    assert.notEqual(phase(state), "input");

    mock.timers.tick(simonSaysPlaybackMs(1, 1));
    assert.equal(phase(state), "go");
  });

  it("rejects taps during watch", () => {
    const state = pair();
    game.onInit(state);
    const color = data(state).sequence[0];
    assert.equal(phase(state), "watch");

    game.onMessage(client("a"), { action: "tap", color }, state);
    game.onMessage(client("b"), { action: "tap", color: 99 }, state);
    assert.equal(phase(state), "watch");
    assert.deepEqual(data(state).progress, {});
    assert.deepEqual(data(state).failedPlayers, []);
    assert.deepEqual(data(state).activePlayers, ["a", "b"]);
    assert.equal(player(state, "a").gameScore, 0);
    assert.equal(player(state, "b").gameScore, 0);

    mock.timers.tick(simonSaysPlaybackMs(1, 1) - 1);
    game.onMessage(client("a"), { action: "tap", color }, state);
    assert.equal(phase(state), "watch");
    assert.deepEqual(data(state).progress, {});
    assert.deepEqual(data(state).failedPlayers, []);
  });

  it("counts a tap during go and keeps that progress for the full input window", () => {
    const state = pair();
    game.onInit(state);
    openGo(game, state, 1, 1);
    const first = data(state).sequence[0];
    mock.timers.tick(GO_PHASE_MS);
    game.onMessage(client("a"), { action: "tap", color: first }, state);
    game.onMessage(client("b"), { action: "tap", color: first }, state);
    assert.equal(phase(state), "watch");
    assert.equal(data(state).currentRound, 2);

    openGo(game, state, 2, 2);
    const sequence = data(state).sequence as number[];
    assert.equal(sequence.length, 2);
    game.onMessage(client("a"), { action: "tap", color: sequence[0] }, state);

    const duringGo = data(state);
    assert.equal(duringGo.phase, "go");
    assert.equal(duringGo.progress.a, 1);
    assert.equal(duringGo.progress.b, 0);
    assert.equal(player(state, "a").gameScore, 1);
    assert.equal(duringGo.isGameOver, false);
    assert.equal(duringGo.currentRound, 2);
    assert.equal(state.timer, 1);
    lobbySecond(game, state);
    assert.equal(phase(state), "go");
    assert.equal(state.timer, 1);
    assert.equal(data(state).progress.a, 1);

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(state), "go");
    assert.equal(data(state).progress.a, 1);
    mock.timers.tick(1);

    const duringInput = data(state);
    assert.equal(duringInput.phase, "input");
    assert.equal(duringInput.progress.a, 1);
    assert.equal(duringInput.progress.b, 0);
    assert.equal(state.timer, simonSaysInputSeconds(2));
    assert.equal(duringInput.isGameOver, false);
    assert.equal(duringInput.currentRound, 2);

    game.onMessage(client("a"), { action: "tap", color: sequence[1] }, state);
    assert.equal(data(state).progress.a, 2);
    assert.equal(player(state, "a").gameScore, 2);
    assert.equal(phase(state), "input");
    assert.equal(data(state).isGameOver, false);
  });

  it("counts a go tap in 1v1, 2v2, and battle royale", () => {
    const names: Record<string, string> = { a: "Ada", b: "Bea", c: "Cal", d: "Dee" };
    const modes: Array<{ type: string; ids: string[] }> = [
      { type: "1v1", ids: ["a", "b"] },
      { type: "2v2", ids: ["a", "b", "c", "d"] },
      { type: "BR", ids: ["a", "b", "c"] },
    ];

    for (const mode of modes) {
      const state = makeState({
        type: mode.type,
        category: "Simon Says",
        players: mode.ids.map((id) => ({ id, name: names[id] })),
      });
      game.onInit(state);
      assert.equal(state.currentGameType, mode.type);
      openGo(game, state, 1, 1);
      const color = data(state).sequence[0];
      game.onMessage(client("a"), { action: "tap", color }, state);

      const duringGo = data(state);
      assert.equal(duringGo.phase, "go", mode.type);
      assert.equal(duringGo.progress.a, 1, mode.type);
      assert.equal(player(state, "a").gameScore, 1, mode.type);
      for (const id of mode.ids) {
        if (id !== "a") assert.equal(duringGo.progress[id], 0, `${mode.type} ${id}`);
      }
      assert.equal(duringGo.isGameOver, false, mode.type);
      assert.deepEqual(duringGo.activePlayers, mode.ids, mode.type);

      mock.timers.tick(GO_PHASE_MS);
      const duringInput = data(state);
      assert.equal(duringInput.phase, "input", mode.type);
      assert.equal(duringInput.progress.a, 1, mode.type);
      assert.equal(state.timer, simonSaysInputSeconds(1), mode.type);
      assert.equal(duringInput.isGameOver, false, mode.type);
      assert.deepEqual(duringInput.activePlayers, mode.ids, mode.type);
    }
  });

  it("a completion during go waits out GO, then advances the round", () => {
    const solo = roundState([{ id: "a", name: "Ada" }]);
    game.onInit(solo);
    openGo(game, solo, 1, 1);
    const soloColor = data(solo).sequence[0];
    game.onMessage(client("a"), { action: "tap", color: soloColor }, solo);

    assert.equal(phase(solo), "go");
    assert.equal(data(solo).progress.a, 1);
    assert.equal(player(solo, "a").gameScore, 1);
    assert.equal(data(solo).isGameOver, false);
    assert.equal(data(solo).currentRound, 1);
    assert.equal(solo.timer, 1);

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(solo), "go");
    assert.equal(data(solo).currentRound, 1);
    assert.equal(data(solo).isGameOver, false);

    mock.timers.tick(1);
    assert.equal(phase(solo), "watch");
    assert.equal(data(solo).currentRound, 2);
    assert.equal(data(solo).sequence.length, 2);
    assert.equal(player(solo, "a").gameScore, 1);
    assert.equal(data(solo).isGameOver, false);
    assert.deepEqual(data(solo).activePlayers, ["a"]);
    mock.timers.tick(1000);
    assert.equal(phase(solo), "watch");
    assert.equal(data(solo).currentRound, 2);

    const state = pair();
    game.onInit(state);
    openGo(game, state, 1, 1);
    const color = data(state).sequence[0];
    game.onMessage(client("a"), { action: "tap", color }, state);
    assert.equal(phase(state), "go");
    assert.equal(data(state).currentRound, 1);
    game.onMessage(client("b"), { action: "tap", color }, state);

    assert.equal(phase(state), "go");
    assert.equal(data(state).progress.a, 1);
    assert.equal(data(state).progress.b, 1);
    assert.equal(player(state, "a").gameScore, 1);
    assert.equal(player(state, "b").gameScore, 1);
    assert.equal(data(state).isGameOver, false);
    assert.equal(data(state).currentRound, 1);

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(state), "go");
    assert.equal(data(state).currentRound, 1);
    mock.timers.tick(1);
    assert.equal(phase(state), "watch");
    assert.equal(data(state).currentRound, 2);
    assert.equal(data(state).sequence.length, 2);
    assert.deepEqual(data(state).activePlayers, ["a", "b"]);
    assert.equal(data(state).isGameOver, false);
  });

  it("the last player completing during go wins when GO ends, not before", () => {
    const state = pair();
    game.onInit(state);
    openGo(game, state, 1, 1);
    const color = data(state).sequence[0];

    game.onMessage(client("b"), { action: "tap", color: 99 }, state);
    assert.equal(phase(state), "go");
    assert.deepEqual(data(state).failedPlayers, ["b"]);
    assert.deepEqual(data(state).activePlayers, ["a"]);
    assert.equal(data(state).isGameOver, false);

    game.onMessage(client("a"), { action: "tap", color }, state);
    assert.equal(phase(state), "go");
    assert.equal(data(state).progress.a, 1);
    assert.equal(player(state, "a").gameScore, 1);
    assert.equal(data(state).isGameOver, false);
    assert.equal(state.timer, 1);

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(state), "go");
    assert.equal(data(state).isGameOver, false);
    mock.timers.tick(1);

    const done = data(state);
    assert.equal(done.phase, "input");
    assert.equal(done.isGameOver, true);
    assert.deepEqual(done.winners, ["a"]);
    assert.equal(state.timer, 0);
    assert.equal(player(state, "a").gameScore, 1);
    assert.equal(player(state, "b").gameScore, 0);
  });

  it("a wrong tap during go eliminates that player and still opens a full input window", () => {
    const state = pair();
    game.onInit(state);
    openGo(game, state, 1, 1);
    const color = data(state).sequence[0];
    game.onMessage(client("b"), { action: "tap", color: 99 }, state);

    assert.equal(phase(state), "go");
    assert.deepEqual(data(state).failedPlayers, ["b"]);
    assert.deepEqual(data(state).activePlayers, ["a"]);
    assert.equal(data(state).isGameOver, false);
    assert.equal(player(state, "b").gameScore, 0);
    assert.equal(state.timer, 1);

    mock.timers.tick(GO_PHASE_MS);
    const duringInput = data(state);
    assert.equal(duringInput.phase, "input");
    assert.equal(duringInput.isGameOver, false);
    assert.deepEqual(duringInput.activePlayers, ["a"]);
    assert.deepEqual(duringInput.failedPlayers, ["b"]);
    assert.equal(duringInput.progress.a, 0);
    assert.equal(state.timer, simonSaysInputSeconds(1));

    game.onMessage(client("a"), { action: "tap", color }, state);
    const won = data(state);
    assert.equal(won.phase, "input");
    assert.equal(won.isGameOver, true);
    assert.deepEqual(won.winners, ["a"]);
    assert.equal(state.timer, 0);
  });

  it("when every player misses during go, the round ends after GO instead of during it", () => {
    const state = pair();
    game.onInit(state);
    openGo(game, state, 1, 1);
    game.onMessage(client("a"), { action: "tap", color: 99 }, state);
    assert.equal(phase(state), "go");
    assert.equal(data(state).isGameOver, false);
    assert.deepEqual(data(state).activePlayers, ["b"]);

    game.onMessage(client("b"), { action: "tap", color: 99 }, state);
    assert.equal(phase(state), "go");
    assert.equal(data(state).isGameOver, false);
    assert.deepEqual(data(state).failedPlayers, ["a", "b"]);
    assert.deepEqual(data(state).activePlayers, []);
    assert.equal(state.timer, 1);

    mock.timers.tick(GO_PHASE_MS - 1);
    assert.equal(phase(state), "go");
    assert.equal(data(state).isGameOver, false);
    mock.timers.tick(1);

    const done = data(state);
    assert.equal(done.phase, "input");
    assert.equal(done.isGameOver, true);
    assert.deepEqual(done.winners, []);
    assert.equal(state.timer, 0);
  });

  it("starts the next watch from the sped-up playback length and a fresh input window", () => {
    const state = roundState([{ id: "a", name: "Ada" }]);
    game.onInit(state);
    mock.timers.tick(simonSaysPlaybackMs(1, 1));
    const first = data(state).sequence[0];
    mock.timers.tick(GO_PHASE_MS);
    game.onMessage(client("a"), { action: "tap", color: first }, state);

    assert.equal(phase(state), "watch");
    assert.equal(data(state).currentRound, 2);
    assert.equal(data(state).sequence.length, 2);
    assert.equal(player(state, "a").gameScore, 1);

    const playback = simonSaysPlaybackMs(2, 2);
    mock.timers.tick(playback - 1);
    assert.equal(phase(state), "watch");
    mock.timers.tick(1);
    assert.equal(phase(state), "go");
    mock.timers.tick(GO_PHASE_MS);
    assert.equal(phase(state), "input");
    assert.equal(state.timer, simonSaysInputSeconds(2));
    assert.equal(data(state).progress.a, 0);
  });

  it("gives a reconnecting player the phase and countdown already in synced state", () => {
    const state = pair();
    game.onInit(state);

    mock.timers.tick(400);
    assert.equal(phase(state), "watch");
    player(state, "b").gameData = "{}";
    game.onPlayerReconnect("b", state);
    assert.equal(data(state, "b").phase, "watch");
    assert.equal(data(state, "a").phase, "watch");

    mock.timers.tick(simonSaysPlaybackMs(1, 1) - 400);
    mock.timers.tick(400);
    assert.equal(phase(state), "go");
    player(state, "b").gameData = JSON.stringify({ phase: "watch" });
    game.onPlayerReconnect("b", state);
    assert.equal(data(state, "b").phase, "go");
    assert.equal(data(state, "a").phase, "go");

    mock.timers.tick(GO_PHASE_MS - 400);
    assert.equal(phase(state), "input");
    const full = simonSaysInputSeconds(1);
    assert.equal(state.timer, full);
    mock.timers.tick(2000);
    assert.equal(phase(state), "input");
    assert.equal(state.timer, full - 2);

    player(state, "b").gameData = JSON.stringify({ phase: "watch" });
    game.onPlayerReconnect("b", state);
    assert.equal(data(state, "b").phase, "input");
    assert.equal(data(state, "a").phase, "input");
    assert.equal(state.timer, full - 2);
    assert.equal(data(state, "b").currentRound, 1);
    assert.equal(data(state, "b").sequence, undefined);
    assert.equal(data(state, "b").sequenceLength, 1);
  });

  it("leaves other games on the one-second room clock", () => {
    const state = makeState({
      type: "1v1",
      category: "Tapping Race",
      players: [
        { id: "a", name: "Ada" },
        { id: "b", name: "Bea" },
      ],
    });
    const race = new TappingRace();
    state.timer = 20;
    race.onInit(state);
    lobbySecond(race, state);
    lobbySecond(race, state);
    assert.equal(state.timer, 18);
    assert.equal(player(state, "a").gameData, "{}");
    assert.equal(typeof (race as { onPlayerReconnect?: unknown }).onPlayerReconnect, "undefined");
  });
});

describe("Simon Says rejoin through the room", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("a player who drops mid-watch and reconnects sees input and the current countdown", async () => {
    const room = new LobbyRoom();
    room.onCreate({});
    const broadcasts: Array<{ type: string; payload: unknown }> = [];
    room.broadcast = ((type: string, payload?: unknown) => {
      broadcasts.push({ type, payload });
    }) as LobbyRoom["broadcast"];
    room.disconnect = (() => Promise.resolve()) as LobbyRoom["disconnect"];

    const ada = join(room, "ada", "Ada");
    const bea = join(room, "bea", "Bea");
    join(room, "cal", "Cal");
    assert.equal(room.forceWheelPhase("BR", "Simon Says", ["ada", "bea", "cal"]), true);
    room.startPlayingPhase();

    const playback = simonSaysPlaybackMs(1, 1);
    assert.equal(seatPhase(room, "bea"), "watch");

    const pending = beginGrace(room, bea);
    assert.equal(seatPhase(room, "bea"), "watch");
    assert.equal(room.state.selectedPlayers.includes("bea"), false);

    mock.timers.tick(playback);
    assert.equal(seatPhase(room, "ada"), "go");
    assert.equal(seatPhase(room, "bea"), "watch");

    mock.timers.tick(GO_PHASE_MS);
    assert.equal(seatPhase(room, "ada"), "input");
    assert.equal(room.state.timer, simonSaysInputSeconds(1));
    assert.equal(seatPhase(room, "bea"), "watch");

    mock.timers.tick(2000);
    assert.equal(room.state.timer, simonSaysInputSeconds(1) - 2);
    assert.equal(seatPhase(room, "ada"), "input");

    await finishGrace(room, bea, pending, true);

    assert.equal(seatPhase(room, "bea"), "input");
    assert.equal(seatPhase(room, "ada"), "input");
    assert.equal(JSON.parse(room.state.players.get("bea")!.gameData).sequence, undefined);
    assert.equal(JSON.parse(room.state.players.get("bea")!.gameData).sequenceLength, 1);
    assert.equal(room.state.timer, simonSaysInputSeconds(1) - 2);
    assert.equal(ada.sessionId, "ada");

    room.onDispose();
  });

  it("accepts a game_action tap during go and drops one during watch", () => {
    const modes: Array<{ type: string; names: string[] }> = [
      { type: "1v1", names: ["ada", "bea"] },
      { type: "2v2", names: ["ada", "bea", "cal", "dee"] },
      { type: "BR", names: ["ada", "bea", "cal"] },
    ];

    for (const mode of modes) {
      const room = new LobbyRoom();
      room.onCreate({});
      room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
      room.disconnect = (() => Promise.resolve()) as LobbyRoom["disconnect"];
      const seats = mode.names.map((id, index) => join(room, id, `Player ${index + 1}`));
      assert.equal(room.forceWheelPhase(mode.type, "Simon Says", mode.names), true, mode.type);
      assert.equal(room.state.currentGameType, mode.type);
      room.startPlayingPhase();

      assert.equal(seatPhase(room, mode.names[0]), "watch");
      const watching = JSON.parse(room.state.players.get(mode.names[0])!.gameData);
      emit(room, "game_action", seats[0], { action: "tap", color: watching.sequence[0] });
      emit(room, "game_action", seats[1], { action: "tap", color: 99 });
      const ignored = JSON.parse(room.state.players.get(mode.names[0])!.gameData);
      assert.equal(ignored.phase, "watch", mode.type);
      assert.deepEqual(ignored.progress, {}, mode.type);
      assert.deepEqual(ignored.failedPlayers, [], mode.type);

      mock.timers.tick(simonSaysPlaybackMs(1, 1));
      assert.equal(seatPhase(room, mode.names[0]), "go", mode.type);
      const color = JSON.parse(room.state.players.get(mode.names[0])!.gameData).sequence[0];
      emit(room, "game_action", seats[0], { action: "tap", color });

      const duringGo = JSON.parse(room.state.players.get(mode.names[0])!.gameData);
      assert.equal(duringGo.phase, "go", mode.type);
      assert.equal(duringGo.progress[mode.names[0]], 1, mode.type);
      assert.equal(room.state.players.get(mode.names[0])!.gameScore, 1, mode.type);
      assert.equal(duringGo.isGameOver, false, mode.type);

      mock.timers.tick(GO_PHASE_MS);
      const duringInput = JSON.parse(room.state.players.get(mode.names[0])!.gameData);
      assert.equal(duringInput.phase, "input", mode.type);
      assert.equal(duringInput.progress[mode.names[0]], 1, mode.type);
      assert.equal(room.state.timer, simonSaysInputSeconds(1), mode.type);
      assert.equal(duringInput.isGameOver, false, mode.type);

      room.activeGame?.onEnd(room.state);
      room.onDispose();
    }
  });
});

interface FakeClient {
  sessionId: string;
  sent: Array<{ type: string; payload: unknown }>;
  send(type: string, payload: unknown): void;
  enqueueRaw(): void;
  reconnectionToken?: string;
}

function join(room: LobbyRoom, id: string, name: string): FakeClient {
  const fake: FakeClient = {
    sessionId: id,
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(fake as unknown as LobbyRoom["clients"][number]);
  room.onJoin(fake as unknown as Client, { name });
  return fake;
}

function seatPhase(room: LobbyRoom, id: string): string {
  return JSON.parse(room.state.players.get(id)!.gameData || "{}").phase;
}

function emit(room: LobbyRoom, type: string, sender: FakeClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, sender, message);
}

function beginGrace(room: LobbyRoom, client: FakeClient): Promise<unknown> {
  client.reconnectionToken = `${client.sessionId}-grace`;
  return room.onLeave(client as unknown as Client, 1006);
}

async function finishGrace(
  room: LobbyRoom,
  client: FakeClient,
  pending: Promise<unknown>,
  reconnect: boolean,
): Promise<void> {
  const token = client.reconnectionToken ?? "";
  const internal = room as unknown as {
    _reconnections: Record<string, [string, { resolve: (value: unknown) => void; reject: (value: unknown) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
    _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
  };
  const timer = internal._reservedSeatTimeouts?.[client.sessionId];
  if (timer) clearTimeout(timer);
  const entry = internal._reconnections[token];
  assert.ok(entry, "grace reservation was not armed");
  if (reconnect) {
    entry[1].resolve({ sessionId: client.sessionId, reconnectionToken: token });
  } else {
    entry[1].reject(false);
  }
  await pending;
  if (internal._autoDisposeTimeout) clearTimeout(internal._autoDisposeTimeout);
}
