import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CloseCode, type Client } from "@colyseus/core";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";

/**
 * Respin is ignored, and the card stays in hand, until this round's wheel has
 * committed a result (`wheelLanded`). That is the same silent miss as a Respin
 * played outside chart/wheel or while a card lock is held: no CardErrorEvent.
 */

interface Broadcast {
  type: string;
  payload: unknown;
}

interface Sent {
  type: string;
  payload: unknown;
}

interface FakeClient {
  sessionId: string;
  sent: Sent[];
  send(type: string, payload?: unknown): void;
  enqueueRaw(): void;
}

function bootRoom(): { room: LobbyRoom; broadcasts: Broadcast[] } {
  const room = new LobbyRoom();
  room.onCreate({});
  const broadcasts: Broadcast[] = [];
  room.broadcast = ((type: string, payload?: unknown) => {
    broadcasts.push({ type, payload });
  }) as LobbyRoom["broadcast"];
  return { room, broadcasts };
}

function addPlayer(room: LobbyRoom, id: string, host = false): FakeClient {
  const player = new Player();
  player.id = id;
  player.name = id;
  player.isHost = host;
  player.isConnected = true;
  room.state.players.set(id, player);
  const client: FakeClient = {
    sessionId: id,
    sent: [],
    send(type: string, payload?: unknown) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  return client;
}

function seat(ids: string[]): { room: LobbyRoom; broadcasts: Broadcast[]; clients: FakeClient[] } {
  const { room, broadcasts } = bootRoom();
  const clients = ids.map((id, index) => addPlayer(room, id, index === 0));
  return { room, broadcasts, clients };
}

function emit(room: LobbyRoom, type: string, client: FakeClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, client, message);
}

function ready(room: LobbyRoom, client: FakeClient): void {
  emit(room, "ready", client, { isReady: true });
}

function cardLocked(room: LobbyRoom): boolean {
  return (room as unknown as { isCardLocked: boolean }).isCardLocked;
}

function hand(room: LobbyRoom, id: string): string[] {
  return room.state.players.get(id)?.cards.toArray() ?? [];
}

function give(room: LobbyRoom, id: string, cardId: string): void {
  const player = room.state.players.get(id);
  assert.ok(player);
  player.cards.push(cardId);
}

function play(room: LobbyRoom, client: FakeClient, cardId: string, extra: Record<string, unknown> = {}): void {
  emit(room, "use_card", client, { cardId, ...extra });
}

function ofType(broadcasts: Broadcast[], type: string): Broadcast[] {
  return broadcasts.filter((entry) => entry.type === type);
}

function errors(client: FakeClient): Sent[] {
  return client.sent.filter((entry) => entry.type === "CardErrorEvent");
}

function useManualTimers() {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  let nextId = 1;
  const pending = new Map<number, () => void>();
  global.setTimeout = ((callback: TimerHandler) => {
    const id = nextId++;
    pending.set(id, () => {
      if (typeof callback === "function") callback();
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  global.clearTimeout = ((id: number) => {
    pending.delete(id);
  }) as unknown as typeof clearTimeout;
  return {
    flush() {
      const batch = [...pending.values()];
      pending.clear();
      for (const callback of batch) callback();
    },
    restore() {
      global.setTimeout = realSetTimeout;
      global.clearTimeout = realClearTimeout;
      pending.clear();
    },
  };
}

function enterChart(room: LobbyRoom, clients: FakeClient[]): void {
  for (const client of clients) ready(room, client);
  assert.equal(room.state.phase, "chart");
  assert.equal(room.state.wheelLanded, false);
}

function spin(room: LobbyRoom, clients: FakeClient[]): void {
  assert.equal(room.state.phase, "chart");
  for (const client of clients) ready(room, client);
  assert.equal(room.state.phase, "wheel");
  assert.equal(room.state.wheelLanded, true);
}

describe("respin only after the wheel lands", { concurrency: 1 }, () => {
  it("ignores a Respin sent before the wheel has landed and keeps the card", () => {
    const { room, broadcasts, clients } = seat(["ada", "bea"]);
    const [ada, bea] = clients;
    enterChart(room, clients);
    give(room, "ada", "RESPIN");
    const adaPlayer = room.state.players.get("ada");
    assert.ok(adaPlayer);
    adaPlayer.isReady = true;
    room.state.currentCategory = "Scrabble";
    room.state.currentGameType = "1v1";
    room.state.selectedPlayers.push("ada", "bea");

    play(room, ada, "RESPIN");

    assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.wheelLanded, false);
    assert.equal(room.state.currentCategory, "Scrabble");
    assert.equal(room.state.currentGameType, "1v1");
    assert.deepEqual(room.state.selectedPlayers.toArray(), ["ada", "bea"]);
    assert.equal(room.state.roundCount, 0);
    assert.equal(adaPlayer.isReady, true);
    assert.equal(room.state.players.get("bea")?.isReady, false);
    assert.equal(cardLocked(room), false);
    assert.equal(adaPlayer.activeEffects, "");
    assert.equal(ofType(broadcasts, "CardUsedEvent").length, 0);
    assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 0);
    assert.equal(errors(ada).length, 0);
    assert.equal(errors(bea).length, 0);
  });

  it("re-spins after the wheel lands, and rejects another Respin until that spin lands", () => {
    const timers = useManualTimers();
    const { room, broadcasts, clients } = seat(["ada", "bea"]);
    const [ada] = clients;
    try {
      enterChart(room, clients);
      spin(room, clients);
      const category = room.state.currentCategory;
      const gameType = room.state.currentGameType;
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 1);

      give(room, "ada", "RESPIN");
      give(room, "ada", "RESPIN");
      play(room, ada, "RESPIN");

      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(cardLocked(room), true);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.currentCategory, category);
      assert.equal(room.state.currentGameType, gameType);
      assert.equal(room.state.roundCount, 0);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 1);
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 1);
      assert.equal((ofType(broadcasts, "CardUsedEvent")[0].payload as { cardId: string }).cardId, "RESPIN");

      play(room, ada, "RESPIN");

      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(cardLocked(room), true);
      assert.equal(room.state.currentCategory, category);
      assert.equal(room.state.currentGameType, gameType);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 1);
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 1);
      assert.equal(errors(ada).length, 0);

      timers.flush();
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.wheelLanded, true);
      assert.equal(cardLocked(room), true);
      assert.equal(room.state.roundCount, 0);
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 2);
      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);

      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.wheelLanded, true);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 1);

      timers.flush();
      assert.equal(cardLocked(room), false);
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.phase, "wheel");

      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), []);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 2);

      timers.flush();
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.roundCount, 0);
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 3);
    } finally {
      timers.restore();
    }
  });

  it("keeps wheelLanded through resolution and clears it on the next chart", () => {
    const timers = useManualTimers();
    const { room, broadcasts, clients } = seat(["ada", "bea"]);
    const [ada] = clients;
    try {
      enterChart(room, clients);
      spin(room, clients);
      assert.equal(room.state.wheelLanded, true);

      room.startResolutionPhase();
      assert.equal(room.state.phase, "resolution");
      assert.equal(room.state.roundCount, 1);
      assert.equal(room.state.wheelLanded, true);

      for (const id of room.state.selectedPlayers.toArray()) {
        const client = clients.find((entry) => entry.sessionId === id);
        assert.ok(client);
        ready(room, client);
        if (room.state.phase !== "resolution") break;
      }
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.roundCount, 1);
      assert.equal(room.state.wheelLanded, false);

      give(room, "ada", "RESPIN");
      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.wheelLanded, false);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 0);
      assert.equal(errors(ada).length, 0);

      spin(room, clients);
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.roundCount, 1);
      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), []);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 1);
    } finally {
      timers.restore();
    }
  });

  it("clears wheelLanded when the round aborts back to the chart", async () => {
    const { room, clients } = seat(["ada", "bea"]);
    const [ada, bea] = clients;
    room.state.phase = "chart";
    assert.equal(room.forceWheelPhase("1v1", "Trivia", ["ada", "bea"]), true);
    assert.equal(room.state.currentGameType, "1v1");
    assert.equal(room.state.wheelLanded, true);

    await room.onLeave(bea as unknown as Client, CloseCode.CONSENTED);

    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.wheelLanded, false);
    assert.equal(room.state.roundCount, 0);
    give(room, "ada", "RESPIN");
    play(room, ada, "RESPIN");
    assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.wheelLanded, false);
    assert.equal(errors(ada).length, 0);
  });

  it("ignores Respin during the countdown after a land, and keeps wheelLanded", () => {
    const { room, clients } = seat(["ada", "bea"]);
    const [ada] = clients;
    try {
      enterChart(room, clients);
      spin(room, clients);
      room.startCountdownPhase();
      assert.equal(room.state.phase, "countdown");
      assert.equal(room.state.wheelLanded, true);
      give(room, "ada", "RESPIN");
      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.phase, "countdown");
      assert.equal(room.state.wheelLanded, true);
      assert.equal(cardLocked(room), false);
      assert.equal(errors(ada).length, 0);
    } finally {
      if (room.gameLoopInterval) clearInterval(room.gameLoopInterval);
    }
  });

  for (const mode of ["1v1", "2v2", "BR"] as const) {
    const ids = mode === "2v2" ? ["ada", "bea", "cal", "dee"] : mode === "BR" ? ["ada", "bea", "cal"] : ["ada", "bea"];
    const category = mode === "2v2" ? "Lumber Cut" : "Trivia";

    it(`rejects Respin before a ${mode} result and re-spins after that wheel lands`, () => {
      const timers = useManualTimers();
      const { room, broadcasts, clients } = seat(ids);
      const ada = clients[0];
      try {
        room.state.phase = "chart";
        give(room, "ada", "RESPIN");
        play(room, ada, "RESPIN");
        assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
        assert.equal(room.state.phase, "chart");
        assert.equal(room.state.wheelLanded, false);
        assert.equal(ofType(broadcasts, "CardUsedEvent").length, 0);

        assert.equal(room.forceWheelPhase(mode, category, ids), true);
        assert.equal(room.state.currentGameType, mode);
        assert.equal(room.state.currentCategory, category);
        assert.equal(room.state.wheelLanded, true);
        assert.equal(room.state.phase, "wheel");

        play(room, ada, "RESPIN");
        assert.deepEqual(hand(room, "ada"), []);
        assert.equal(room.state.wheelLanded, false);
        assert.equal(ofType(broadcasts, "CardUsedEvent").length, 1);
        assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 1);

        timers.flush();
        assert.equal(room.state.phase, "wheel");
        assert.equal(room.state.wheelLanded, true);
        assert.equal(room.state.roundCount, 0);
        assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 2);
      } finally {
        timers.restore();
      }
    });
  }

  it("rejects Respin on a betting chart and re-spins after that Battle Royale wheel lands", () => {
    const timers = useManualTimers();
    const { room, broadcasts, clients } = seat(["ada", "bea"]);
    const [ada, bea] = clients;
    try {
      room.state.roundCount = 4;
      room.state.phase = "chart";
      room.state.isBettingRound = true;
      give(room, "ada", "RESPIN");
      const scoreBefore = room.state.players.get("ada")?.score;

      play(room, ada, "RESPIN");

      assert.deepEqual(hand(room, "ada"), ["RESPIN"]);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.wheelLanded, false);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.bettingPot, 0);
      assert.equal(room.state.roundCount, 4);
      assert.equal(room.state.players.get("ada")?.score, scoreBefore);
      assert.equal(ofType(broadcasts, "CardUsedEvent").length, 0);
      assert.equal(ofType(broadcasts, "BettingRoundEvent").length, 0);

      ready(room, ada);
      ready(room, bea);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.bettingPot, 6);
      assert.equal(room.state.roundCount, 4);
      assert.equal(room.state.players.get("ada")?.score, 2);
      assert.equal(room.state.players.get("bea")?.score, 2);

      play(room, ada, "RESPIN");
      assert.deepEqual(hand(room, "ada"), []);
      assert.equal(room.state.wheelLanded, false);
      assert.equal(room.state.bettingPot, 6);
      assert.equal(room.state.players.get("ada")?.score, 2);

      timers.flush();
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.wheelLanded, true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.bettingPot, 6);
      assert.equal(room.state.roundCount, 4);
      assert.equal(room.state.players.get("ada")?.score, 2);
      assert.equal(room.state.players.get("bea")?.score, 2);
      assert.equal(ofType(broadcasts, "BettingRoundEvent").length, 1);
      assert.equal(ofType(broadcasts, "SpinWheelEvent").length, 2);
    } finally {
      timers.restore();
    }
  });

  it("still plays Wild Card, Turbo, and Double Points before the wheel has landed", () => {
    const timers = useManualTimers();
    try {
      const wild = seat(["ada", "bea"]);
      wild.room.state.phase = "chart";
      give(wild.room, "ada", "WILD CARD");
      play(wild.room, wild.clients[0], "WILD CARD", {
        category: "Trivia",
        type: "1v1",
        selectedPlayers: ["ada", "bea"],
      });
      assert.deepEqual(hand(wild.room, "ada"), []);
      assert.equal(wild.room.state.wheelLanded, false);
      assert.equal(ofType(wild.broadcasts, "CardUsedEvent").length, 1);
      timers.flush();
      assert.equal(wild.room.state.phase, "wheel");
      assert.equal(wild.room.state.currentCategory, "Trivia");
      assert.equal(wild.room.state.wheelLanded, true);
      timers.flush();
      assert.equal(cardLocked(wild.room), false);

      give(wild.room, "bea", "RESPIN");
      play(wild.room, wild.clients[1], "RESPIN");
      assert.deepEqual(hand(wild.room, "bea"), []);
      assert.equal(wild.room.state.wheelLanded, false);

      const turbo = seat(["ada", "bea"]);
      turbo.room.state.phase = "chart";
      turbo.room.state.wheelLanded = false;
      turbo.room.state.currentCategory = "Scrabble";
      turbo.room.state.selectedPlayers.push("ada");
      give(turbo.room, "ada", "TURBO");
      play(turbo.room, turbo.clients[0], "TURBO");
      assert.deepEqual(hand(turbo.room, "ada"), []);
      assert.equal(JSON.parse(turbo.room.state.players.get("ada")?.activeEffects || "{}").turbo, true);
      assert.equal(turbo.room.state.phase, "chart");
      assert.equal(turbo.room.state.wheelLanded, false);

      const doubled = seat(["ada", "bea"]);
      doubled.room.state.phase = "chart";
      doubled.room.state.wheelLanded = false;
      doubled.room.state.currentCategory = "Scrabble";
      doubled.room.state.selectedPlayers.push("ada");
      give(doubled.room, "ada", "DOUBLE POINTS");
      play(doubled.room, doubled.clients[0], "DOUBLE POINTS");
      assert.deepEqual(hand(doubled.room, "ada"), []);
      assert.equal(JSON.parse(doubled.room.state.players.get("ada")?.activeEffects || "{}").doublePoints, true);
      assert.equal(doubled.room.state.phase, "chart");
      assert.equal(doubled.room.state.wheelLanded, false);
    } finally {
      timers.restore();
    }
  });
});
