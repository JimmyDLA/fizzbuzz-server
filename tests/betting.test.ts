import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CloseCode, type Client } from "@colyseus/core";
import { HotPotato } from "../src/games/HotPotato";
import { LumberCut } from "../src/games/LumberCut";
import { MathProblem } from "../src/games/MathProblem";
import { ScreenPainting } from "../src/games/ScreenPainting";
import { SimonSays } from "../src/games/SimonSays";
import { TappingRace } from "../src/games/TappingRace";
import { Trivia } from "../src/games/Trivia";
import { client } from "./helpers";
import {
  BETTING_PAYOUT_EVENT,
  BETTING_ROUND_EVENT,
  type BettingPayoutPayload,
  type BettingRoundPayload,
  bettingPayoutWithDoublePoints,
  isBettingRound,
  placeWeights,
  splitPot,
  wagerForPoints,
} from "../src/rooms/betting";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";

/**
 * Every 5th round stakes min(3, points), forces Battle Royale, and pays the
 * pot by rank instead of +3. Place weight is the Top-Heavy Poker Split for
 * the table size. Drinks still come from the mini-game.
 */

/** Everyone bets 3. Largest remainder, and a better place wins a remainder tie. */
const RANK_TABLE: Record<number, number[]> = {
  1: [3],
  2: [6, 0],
  3: [7, 2, 0],
  4: [8, 4, 0, 0],
  5: [9, 4, 2, 0, 0],
  6: [11, 5, 2, 0, 0, 0],
  8: [14, 7, 3, 0, 0, 0, 0, 0],
  12: [21, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

interface Broadcast {
  type: string;
  payload: unknown;
}

interface FakeClient {
  sessionId: string;
  sent: Array<{ type: string; payload: unknown }>;
  send(type: string, payload: unknown): void;
  enqueueRaw(): void;
}

function bootRoom(): { room: LobbyRoom; broadcasts: Broadcast[] } {
  const room = new LobbyRoom();
  room.onCreate({});
  const broadcasts: Broadcast[] = [];
  room.broadcast = ((type: string, payload?: unknown) => {
    broadcasts.push({ type, payload });
  }) as LobbyRoom["broadcast"];
  room.disconnect = (() => Promise.resolve()) as LobbyRoom["disconnect"];
  return { room, broadcasts };
}

function addPlayer(
  room: LobbyRoom,
  id: string,
  options: { score?: number; host?: boolean } = {},
): FakeClient {
  const player = new Player();
  player.id = id;
  player.name = id;
  player.isHost = options.host ?? false;
  player.isConnected = true;
  player.score = options.score ?? 0;
  room.state.players.set(id, player);
  const client: FakeClient = {
    sessionId: id,
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  return client;
}

function emit(room: LobbyRoom, type: string, client: FakeClient, message?: unknown): void {
  const events = (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents;
  events.emit(type, client, message);
}

function discardPending(room: LobbyRoom, client: FakeClient): void {
  const player = room.state.players.get(client.sessionId);
  if (!player?.pendingDiscard) return;
  while (player.pendingDiscard && player.cards.length > 2) {
    emit(room, "discard_card", client, { cardIndex: player.cards.length - 1 });
  }
}

function ready(room: LobbyRoom, client: FakeClient): void {
  discardPending(room, client);
  emit(room, "ready", client, { isReady: true });
}

function enterChart(room: LobbyRoom, clients: FakeClient[]): void {
  for (const client of clients) ready(room, client);
  assert.equal(room.state.phase, "chart");
}

function spin(room: LobbyRoom, clients: FakeClient[]): void {
  for (const client of clients) ready(room, client);
  assert.equal(room.state.phase, "wheel");
}

function leaveResolution(room: LobbyRoom, clients: FakeClient[]): void {
  room.state.phase = "resolution";
  for (const id of room.state.selectedPlayers.toArray()) {
    const player = room.state.players.get(id);
    if (!player?.isConnected) continue;
    const client = clients.find((entry) => entry.sessionId === id);
    assert.ok(client, `selected player ${id} has a client`);
    ready(room, client);
    if (room.state.phase !== "resolution") return;
  }
}

/** Chart → wheel → resolution, with no mini-game result in between. */
function playUnresolvedRounds(room: LobbyRoom, clients: FakeClient[], count: number): void {
  for (let offset = 0; offset < count; offset += 1) {
    spin(room, clients);
    room.startResolutionPhase();
    leaveResolution(room, clients);
  }
}

function beginGrace(room: LobbyRoom, client: FakeClient): Promise<unknown> {
  (client as FakeClient & { reconnectionToken?: string }).reconnectionToken = `${client.sessionId}-grace`;
  return room.onLeave(client as unknown as Client, 1006);
}

async function finishGrace(
  room: LobbyRoom,
  client: FakeClient,
  pending: Promise<unknown>,
  reconnect: boolean,
): Promise<void> {
  const token = (client as FakeClient & { reconnectionToken?: string }).reconnectionToken ?? "";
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

function events<T>(broadcasts: Broadcast[], type: string): T[] {
  return broadcasts.filter((entry) => entry.type === type).map((entry) => entry.payload as T);
}

function distinctPlacements(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    playerId: `p${index + 1}`,
    standing: count - index,
  }));
}

describe("betting round detection", () => {
  it("is every positive multiple of 5, including a final round", () => {
    for (const round of [0, 1, 2, 3, 4, 6, 9, 11, 14, 16, -5, 5.5]) {
      assert.equal(isBettingRound(round), false, `round ${round}`);
    }
    for (const round of [5, 10, 15, 20, 25, 30, 40, 50]) {
      assert.equal(isBettingRound(round), true, `round ${round}`);
    }
  });

  it("shows the banner on the chart before the spin, and only then takes the stakes", () => {
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 8 });
    const bea = addPlayer(room, "bea", { score: 2 });
    enterChart(room, [ada, bea]);
    assert.equal(room.state.isBettingRound, false);
    assert.equal(room.state.bettingPot, 0);

    playUnresolvedRounds(room, [ada, bea], 4);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.roundCount, 4);
    assert.equal(room.state.isBettingRound, true);
    assert.equal(room.state.bettingPot, 0);
    assert.equal(room.state.players.get("ada")?.score, 8);
    assert.equal(room.state.players.get("bea")?.score, 2);
    assert.equal(events(broadcasts, BETTING_ROUND_EVENT).length, 0);

    spin(room, [ada, bea]);
    assert.equal(room.state.roundCount, 4, "the wheel does not advance roundCount");
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.bettingPot, 5);
    assert.equal(room.state.players.get("ada")?.score, 5);
    assert.equal(room.state.players.get("ada")?.betWager, 3);
    assert.equal(room.state.players.get("ada")?.betNet, -3);
    assert.equal(room.state.players.get("bea")?.score, 0);
    assert.equal(room.state.players.get("bea")?.betWager, 2);
    assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea"]);
    const [opened] = events<BettingRoundPayload>(broadcasts, BETTING_ROUND_EVENT);
    assert.equal(opened.roundCount, 5);
    assert.equal(opened.pot, 5);
    assert.equal(opened.mode, "BR");
    assert.equal(opened.wagers.reduce((sum, entry) => sum + entry.wager, 0), 5);
  });
});

describe("Double Points betting payout", () => {
  it("doubles a positive share only when Double Points is active", () => {
    assert.equal(bettingPayoutWithDoublePoints(7, JSON.stringify({ doublePoints: true })), 14);
    assert.equal(bettingPayoutWithDoublePoints(2, JSON.stringify({ turbo: true, doublePoints: true })), 4);
    assert.equal(bettingPayoutWithDoublePoints(0, JSON.stringify({ doublePoints: true })), 0);
    assert.equal(bettingPayoutWithDoublePoints(7, JSON.stringify({ turbo: true })), 7);
    assert.equal(bettingPayoutWithDoublePoints(7, ""), 7);
    assert.equal(bettingPayoutWithDoublePoints(7, "{"), 7);
  });

  it("pays 1st place 2x the pot share, with matching score, bet fields, and payout event", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 10, host: true });
    addPlayer(room, "bea", { score: 10 });
    addPlayer(room, "cal", { score: 10 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 30;
    room.state.players.get("bea")!.gameScore = 20;
    room.state.players.get("cal")!.gameScore = 10;
    room.state.players.get("ada")!.activeEffects = JSON.stringify({ doublePoints: true });

    room.startWheelPhase();
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const ada = room.state.players.get("ada")!;
    assert.equal(ada.betPayout, 14);
    assert.equal(ada.betNet, 14 - 3);
    assert.equal(ada.score, 10 - 3 + 14);
    assert.equal(room.state.players.get("bea")?.betPayout, 2);
    assert.equal(room.state.players.get("cal")?.betPayout, 0);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    const adaPaid = paid.payouts.find((entry) => entry.playerId === "ada");
    assert.ok(adaPaid);
    assert.equal(adaPaid.payout, 14);
    assert.equal(adaPaid.net, 11);
    assert.equal(adaPaid.net, ada.betNet);

    room.startResolutionPhase();
    assert.equal(ada.score, 21, "resolution does not add a flat +3 on top of the doubled payout");
    assert.equal(ada.betPayout, 14);
    assert.equal(ada.activeEffects, "");
  });

  it("pays 2nd place 2x the pot share when that seat holds Double Points", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 10, host: true });
    addPlayer(room, "bea", { score: 10 });
    addPlayer(room, "cal", { score: 10 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 30;
    room.state.players.get("bea")!.gameScore = 20;
    room.state.players.get("cal")!.gameScore = 10;
    room.state.players.get("bea")!.activeEffects = JSON.stringify({ doublePoints: true });

    room.startWheelPhase();
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    room.startResolutionPhase();

    const bea = room.state.players.get("bea")!;
    assert.equal(room.state.players.get("ada")?.betPayout, 7);
    assert.equal(bea.betPayout, 4);
    assert.equal(bea.betNet, 4 - 3);
    assert.equal(bea.score, 10 - 3 + 4);
    assert.equal(bea.activeEffects, "");
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    const beaPaid = paid.payouts.find((entry) => entry.playerId === "bea");
    assert.ok(beaPaid);
    assert.equal(beaPaid.payout, 4);
    assert.equal(beaPaid.net, 1);
  });

  it("pays 0 to a 0-payout seat that holds Double Points", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 10, host: true });
    addPlayer(room, "bea", { score: 10 });
    addPlayer(room, "cal", { score: 10 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 30;
    room.state.players.get("bea")!.gameScore = 20;
    room.state.players.get("cal")!.gameScore = 10;
    room.state.players.get("cal")!.activeEffects = JSON.stringify({ doublePoints: true });

    room.startWheelPhase();
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    room.startResolutionPhase();

    const cal = room.state.players.get("cal")!;
    assert.equal(cal.betPayout, 0);
    assert.equal(cal.betNet, -3);
    assert.equal(cal.score, 10 - 3);
    assert.equal(cal.activeEffects, "");
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    const calPaid = paid.payouts.find((entry) => entry.playerId === "cal");
    assert.ok(calPaid);
    assert.equal(calPaid.payout, 0);
    assert.equal(calPaid.net, -3);
  });

  it("does not double a no-action refund for a Double Points holder", () => {
    const { room, broadcasts } = bootRoom();
    for (const id of ["ada", "bea", "cal"]) {
      addPlayer(room, id, { score: 4, host: id === "ada" });
    }
    room.state.roundCount = 4;
    room.state.players.get("ada")!.activeEffects = JSON.stringify({ doublePoints: true });
    room.startWheelPhase();
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    assertNoActionRefund(room, broadcasts, { ada: 4, bea: 4, cal: 4 });
    assert.equal(room.state.players.get("ada")?.betPayout, 3);
    assert.equal(room.state.players.get("ada")?.score, 4);
  });

  it("does not double an aborted refund for a Double Points holder", async () => {
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 8 });
    const bea = addPlayer(room, "bea", { score: 8 });
    enterChart(room, [ada, bea]);
    playUnresolvedRounds(room, [ada, bea], 4);
    spin(room, [ada, bea]);
    room.state.players.get("ada")!.activeEffects = JSON.stringify({ doublePoints: true });
    assert.equal(room.state.players.get("ada")?.score, 5);
    assert.equal(room.state.bettingPot, 6);

    room.state.phase = "playing";
    await room.onLeave(bea as unknown as Client, CloseCode.CONSENTED);

    assert.equal(room.state.players.get("ada")?.score, 8);
    const refunds = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    const aborted = refunds[refunds.length - 1];
    assert.equal(aborted.reason, "aborted");
    assert.equal(aborted.refunded, true);
    const adaRefund = aborted.payouts.find((entry) => entry.playerId === "ada");
    assert.ok(adaRefund);
    assert.equal(adaRefund.payout, 3);
  });
});

describe("wagers", () => {
  it("caps the stake at 3 and at the points the player has, including 0", () => {
    assert.equal(wagerForPoints(0), 0);
    assert.equal(wagerForPoints(-4), 0);
    assert.equal(wagerForPoints(Number.NaN), 0);
    assert.equal(wagerForPoints(Number.POSITIVE_INFINITY), 0);
    assert.equal(wagerForPoints(1), 1);
    assert.equal(wagerForPoints(2), 2);
    assert.equal(wagerForPoints(2.9), 2);
    assert.equal(wagerForPoints(3), 3);
    assert.equal(wagerForPoints(4), 3);
    assert.equal(wagerForPoints(50), 3);
  });

  it("takes 0 from a broke player and still ranks them into the pot", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 0 });
    addPlayer(room, "bea", { score: 1 });
    addPlayer(room, "cal", { score: 9 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 30;
    room.state.players.get("bea")!.gameScore = 20;
    room.state.players.get("cal")!.gameScore = 10;

    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.bettingPot, 4);
    assert.equal(room.state.players.get("ada")?.betWager, 0);
    assert.equal(room.state.players.get("ada")?.score, 0);
    assert.equal(room.state.players.get("bea")?.betWager, 1);
    assert.equal(room.state.players.get("bea")?.score, 0);
    assert.equal(room.state.players.get("cal")?.betWager, 3);
    assert.equal(room.state.players.get("cal")?.score, 6);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    // Stakes 0, 1, 3 and pot 4. Top-Heavy weights 75, 25, 0, so the shares are 3, 1, 0.
    // Ada put nothing in and still takes the largest share.
    assert.equal(room.state.players.get("ada")?.score, 3);
    assert.equal(room.state.players.get("ada")?.betPayout, 3);
    assert.equal(room.state.players.get("ada")?.betNet, 3);
    assert.equal(room.state.players.get("ada")?.betRank, 1);
    assert.equal(room.state.players.get("ada")?.drinks, 0);
    assert.equal(room.state.players.get("bea")?.score, 1);
    assert.equal(room.state.players.get("bea")?.betPayout, 1);
    assert.equal(room.state.players.get("bea")?.betNet, 0);
    assert.equal(room.state.players.get("bea")?.drinks, 1);
    assert.equal(room.state.players.get("cal")?.score, 6);
    assert.equal(room.state.players.get("cal")?.betPayout, 0);
    assert.equal(room.state.players.get("cal")?.betNet, -3);
    assert.equal(room.state.players.get("cal")?.drinks, 1);
    assert.equal(room.state.bettingPot, 4);
    assert.equal(room.state.bettingRefunded, false);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    assert.equal(paid.pot, 4);
    assert.equal(paid.payouts.reduce((sum, entry) => sum + entry.payout, 0), 4);
    const adaPaid = paid.payouts.find((entry) => entry.playerId === "ada");
    assert.ok(adaPaid);
    assert.equal(adaPaid.wager, 0);
    assert.equal(adaPaid.payout, 3);
    assert.equal(adaPaid.net, 3);
    assert.equal(adaPaid.rank, 1);
    assert.equal(adaPaid.net, room.state.players.get("ada")?.betNet);
    const otherPayouts = paid.payouts
      .filter((entry) => entry.playerId !== "ada")
      .map((entry) => entry.payout);
    assert.ok(otherPayouts.every((payout) => adaPaid.payout > payout));
  });

  it("pays +0 to a 0-wager player who finishes last", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 1, host: true });
    addPlayer(room, "bea", { score: 0 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 10;
    room.state.players.get("bea")!.gameScore = 1;

    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.bettingPot, 1);
    assert.equal(room.state.players.get("bea")?.betWager, 0);
    assert.equal(room.state.players.get("bea")?.betNet, 0);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    // Top-Heavy weights 100 and 0, pot 1. The winner takes the only coin. Bea nets +0.
    const bea = room.state.players.get("bea")!;
    const ada = room.state.players.get("ada")!;
    assert.equal(bea.betRank, 2);
    assert.equal(bea.betWager, 0);
    assert.equal(bea.betPayout, 0);
    assert.equal(bea.betNet, 0);
    assert.equal(bea.score, 0);
    assert.equal(ada.betRank, 1);
    assert.equal(ada.betPayout, 1);
    assert.equal(ada.betNet, 0);
    assert.equal(ada.score, 1);
    assert.equal(ada.betPayout + bea.betPayout, 1);
    assert.equal(Number.isNaN(bea.betPayout), false);
    assert.equal(Number.isFinite(bea.betNet), true);

    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    const beaPaid = paid.payouts.find((entry) => entry.playerId === "bea");
    assert.ok(beaPaid);
    assert.equal(beaPaid.wager, 0);
    assert.equal(beaPaid.payout, 0);
    assert.equal(beaPaid.net, 0);
    assert.equal(beaPaid.net, bea.betNet);
  });

  it("pays nothing from an all-zero pot and does not produce NaN", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 0, host: true });
    addPlayer(room, "bea", { score: 0 });
    addPlayer(room, "cal", { score: 0 });
    room.state.roundCount = 4;
    room.state.players.get("ada")!.gameScore = 3;
    room.state.players.get("bea")!.gameScore = 2;
    room.state.players.get("cal")!.gameScore = 1;

    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.bettingPot, 0);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    assert.equal(paid.pot, 0);
    assert.equal(room.state.bettingRefunded, false);
    assert.equal(room.state.bettingPot, 0);
    assert.deepEqual(
      ["ada", "bea", "cal"].map((id) => room.state.players.get(id)?.betRank),
      [1, 2, 3],
    );
    for (const id of ["ada", "bea", "cal"]) {
      const player = room.state.players.get(id)!;
      assert.equal(player.betWager, 0, id);
      assert.equal(player.betPayout, 0, id);
      assert.equal(player.betNet, 0, id);
      assert.equal(player.score, 0, id);
      assert.equal(Number.isNaN(player.betPayout), false, id);
      assert.equal(Number.isFinite(player.betNet), true, id);
      assert.equal(Number.isFinite(player.score), true, id);
    }
    assert.equal(paid.payouts.length, 3);
    assert.equal(paid.payouts.reduce((sum, entry) => sum + entry.payout, 0), 0);
    for (const entry of paid.payouts) {
      assert.equal(entry.wager, 0, entry.playerId);
      assert.equal(entry.payout, 0, entry.playerId);
      assert.equal(entry.net, 0, entry.playerId);
      assert.equal(Number.isNaN(entry.payout), false, entry.playerId);
      assert.equal(Number.isFinite(entry.net), true, entry.playerId);
      assert.equal(entry.net, room.state.players.get(entry.playerId)?.betNet);
    }
  });
});

describe("pot split", () => {
  it("uses the Top-Heavy Poker Split weights for each table size", () => {
    assert.deepEqual(placeWeights(1), [100]);
    assert.deepEqual(placeWeights(2), [100, 0]);
    assert.deepEqual(placeWeights(3), [75, 25, 0]);
    assert.deepEqual(placeWeights(4), [70, 30, 0, 0]);
    assert.deepEqual(placeWeights(5), [60, 27, 13, 0, 0]);
    assert.deepEqual(placeWeights(6), [60, 27, 13, 0, 0, 0]);
    assert.deepEqual(placeWeights(8), [60, 27, 13, 0, 0, 0, 0, 0]);
  });

  it("matches the rank table for 1, 2, 3, 4, 5, 6, 8, and 12 players", () => {
    for (const [countText, expected] of Object.entries(RANK_TABLE)) {
      const count = Number(countText);
      const shares = splitPot(distinctPlacements(count), count * 3);
      assert.deepEqual(shares.map((share) => share.payout), expected, `${count} players`);
      assert.deepEqual(shares.map((share) => share.rank), expected.map((_, index) => index + 1));
      assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), count * 3);
    }
  });

  it("averages occupied ranks on ties that cross a paid place and a 0% place", () => {
    const tiedFirst3 = splitPot(
      [
        { playerId: "a", standing: 2 },
        { playerId: "b", standing: 2 },
        { playerId: "c", standing: 0 },
      ],
      9,
    );
    // 2-way tie for 1st in 3p averages (75 + 25) / 2 = 50 each. Pot 9 → 4.5 each, leftover to the earlier seat.
    assert.deepEqual(tiedFirst3.map((share) => share.payout), [5, 4, 0]);
    assert.deepEqual(tiedFirst3.map((share) => share.rank), [1, 1, 3]);
    assert.equal(tiedFirst3.reduce((sum, share) => sum + share.payout, 0), 9);

    const tiedSecond4 = splitPot(
      [
        { playerId: "a", standing: 4 },
        { playerId: "b", standing: 3 },
        { playerId: "c", standing: 3 },
        { playerId: "d", standing: 1 },
      ],
      12,
    );
    // 2-way tie for 2nd in 4p averages (30 + 0) / 2 = 15 each.
    assert.deepEqual(tiedSecond4.map((share) => share.payout), [8, 2, 2, 0]);
    assert.deepEqual(tiedSecond4.map((share) => share.rank), [1, 2, 2, 4]);
    assert.equal(tiedSecond4.reduce((sum, share) => sum + share.payout, 0), 12);

    const threeWay = splitPot(
      [
        { playerId: "a", standing: 1 },
        { playerId: "b", standing: 1 },
        { playerId: "c", standing: 1 },
      ],
      9,
    );
    // 3-way tie for 1st in 3p averages (75 + 25 + 0) / 3.
    assert.deepEqual(threeWay.map((share) => share.payout), [3, 3, 3]);
    assert.equal(threeWay.reduce((sum, share) => sum + share.payout, 0), 9);

    const allWay4 = splitPot(
      ["a", "b", "c", "d"].map((playerId) => ({ playerId, standing: 0 })),
      12,
    );
    assert.deepEqual(allWay4.map((share) => share.payout), [3, 3, 3, 3]);
  });

  it("pays 0 to every 0% rank even when largest remainder still has leftover coins", () => {
    for (const [count, pot] of [[3, 1], [4, 1], [4, 2], [5, 1], [5, 2], [6, 1], [6, 4]] as const) {
      const shares = splitPot(distinctPlacements(count), pot);
      const weights = placeWeights(count);
      for (const share of shares) {
        if ((weights[share.rank - 1] ?? 0) === 0) {
          assert.equal(share.payout, 0, `${count}p pot ${pot} rank ${share.rank}`);
        }
      }
      assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), pot, `${count}p pot ${pot} sum`);
    }

    const four = splitPot(distinctPlacements(4), 1);
    assert.deepEqual(four.map((share) => share.payout), [1, 0, 0, 0]);
    const five = splitPot(distinctPlacements(5), 2);
    assert.deepEqual(five.map((share) => share.payout), [1, 1, 0, 0, 0]);
  });

  it("pays a two-way tie for 1st the same amount in both split modes", () => {
    const tiedFirst = [
      { playerId: "a", standing: 2 },
      { playerId: "b", standing: 2 },
      { playerId: "c", standing: 0 },
    ];
    const equalStakes = { a: 1, b: 1, c: 1 };
    for (const stakes of [undefined, equalStakes]) {
      const small = splitPot(tiedFirst, 3, stakes);
      const large = splitPot(tiedFirst, 6, stakes);
      // Top-Heavy places are 75, 25, 0. a and b average (75+25)/2 = 50. Pot 3 floors
      // to 1, 1, 0. The tie has the larger remainder, so the earlier seat takes the point.
      assert.deepEqual(small.map((share) => share.payout), [2, 1, 0]);
      // Pot 6 floors to 3, 3, 0. The pot divides evenly across the tie.
      assert.deepEqual(large.map((share) => share.payout), [3, 3, 0]);
      assert.deepEqual(small.map((share) => share.rank), [1, 1, 3]);
      assert.equal(small.reduce((sum, share) => sum + share.payout, 0), 3);
      assert.equal(large.reduce((sum, share) => sum + share.payout, 0), 6);
    }

    const lowPot = splitPot(
      [
        { playerId: "a", standing: 2 },
        { playerId: "b", standing: 2 },
        { playerId: "c", standing: 0 },
      ],
      1,
    );
    // Pot 1 has one coin. The tie's remainder beats last place, and the earlier seat takes it.
    assert.deepEqual(lowPot.map((share) => share.payout), [1, 0, 0]);
    assert.equal(lowPot.reduce((sum, share) => sum + share.payout, 0), 1);

    const seven = [3, 3, 2, 1, 1, 1, 0].map((standing, index) => ({
      playerId: `p${index + 1}`,
      standing,
    }));
    const sevenShares = splitPot(seven, 7);
    assert.deepEqual(sevenShares.map((share) => share.payout), [3, 3, 1, 0, 0, 0, 0]);
    assert.equal(sevenShares.reduce((sum, share) => sum + share.payout, 0), 7);

    // Top-Heavy weights, largest remainder. The two players tied for 1st each
    // receive 3 from pot 7. Standings 1, 9, 1, 1, 1, 2, 9, 1, 5, 0, 0.
    const qaStandings = [1, 9, 1, 1, 1, 2, 9, 1, 5, 0, 0];
    const qaShares = splitPot(
      qaStandings.map((standing, index) => ({ playerId: `p${index}`, standing })),
      7,
    );
    const qaById = Object.fromEntries(qaShares.map((share) => [share.playerId, share.payout]));
    assert.deepEqual(qaById, {
      p0: 0,
      p1: 3,
      p2: 0,
      p3: 0,
      p4: 0,
      p5: 0,
      p6: 3,
      p7: 0,
      p8: 1,
      p9: 0,
      p10: 0,
    });
    assert.deepEqual(
      qaShares.filter((share) => share.playerId === "p1" || share.playerId === "p6").map((share) => share.rank),
      [1, 1],
    );
    assert.ok(Math.abs(qaById.p1 - qaById.p6) <= 1);
    assert.equal(qaShares.reduce((sum, share) => sum + share.payout, 0), 7);

    // A four-way tie averages the occupied Top-Heavy place weights, so those
    // seats share it. Pot 2 pays the two earliest seats.
    const fourWay = splitPot(
      [12, 12, 12, 12, 3].map((standing, index) => ({ playerId: `p${index}`, standing })),
      2,
    );
    assert.deepEqual(fourWay.map((share) => share.payout), [1, 1, 0, 0, 0]);
    assert.deepEqual(fourWay.map((share) => share.rank), [1, 1, 1, 1, 5]);
    assert.equal(fourWay.reduce((sum, share) => sum + share.payout, 0), 2);

    // Unequal stakes stay proportional. a and b are tied, but a staked more.
    const uneven = splitPot(tiedFirst, 6, { a: 3, b: 1, c: 1 });
    assert.deepEqual(uneven.map((share) => share.payout), [5, 1, 0]);
    assert.equal(uneven.reduce((sum, share) => sum + share.payout, 0), 6);
  });

  it("keeps a three-way tie equal, then uses earliest selection for a leftover the group cannot share", () => {
    const three = [
      { playerId: "a", standing: 1 },
      { playerId: "b", standing: 1 },
      { playerId: "c", standing: 1 },
    ];
    assert.deepEqual(splitPot(three, 3).map((share) => share.payout), [1, 1, 1]);
    const fallback = splitPot(three, 4);
    assert.deepEqual(fallback.map((share) => share.payout), [2, 1, 1]);
    assert.deepEqual(fallback.map((share) => share.rank), [1, 1, 1]);
    assert.deepEqual(splitPot(three, 4, { a: 2, b: 2, c: 2 }).map((share) => share.payout), [2, 1, 1]);
    assert.deepEqual(splitPot(three, 10).map((share) => share.payout), [4, 3, 3]);
    assert.equal(splitPot(three, 4).reduce((sum, share) => sum + share.payout, 0), 4);

    // A 0 stake is not eligible, so the leftover falls through to the earlier staker.
    const skipped = splitPot(three, 5, { a: 1, b: 0, c: 1 });
    assert.deepEqual(skipped.map((share) => share.payout), [3, 0, 2]);
    assert.equal(skipped.reduce((sum, share) => sum + share.payout, 0), 5);
  });

  it("keeps a middle tie equal unless no rank group can take the leftover", () => {
    const middle = [
      { playerId: "a", standing: 10 },
      { playerId: "b", standing: 5 },
      { playerId: "c", standing: 5 },
      { playerId: "d", standing: 1 },
    ];
    const shares = splitPot(middle, 8);
    assert.deepEqual(shares.map((share) => share.payout), [6, 1, 1, 0]);
    assert.deepEqual(shares.map((share) => share.rank), [1, 2, 2, 4]);
    assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), 8);
    const weighted = splitPot(middle, 8, { a: 1, b: 1, c: 1, d: 1 });
    assert.deepEqual(weighted.map((share) => share.payout), [6, 1, 1, 0]);

    // Two pairs. The lower pair occupies 0% ranks, so they stay at 0 even
    // when a leftover coin is distributed. The earlier of the top pair takes it.
    const pairs = splitPot(
      [
        { playerId: "a", standing: 4 },
        { playerId: "b", standing: 4 },
        { playerId: "c", standing: 1 },
        { playerId: "d", standing: 1 },
      ],
      5,
    );
    assert.deepEqual(pairs.map((share) => share.payout), [3, 2, 0, 0]);
    assert.deepEqual(pairs.map((share) => share.rank), [1, 1, 3, 3]);
    assert.equal(pairs.reduce((sum, share) => sum + share.payout, 0), 5);
  });

  it("averages the weights of a tie and pays a 2nd-place tie 5, 0, 0 from stakes 3, 2, 0", () => {
    const second = splitPot(
      [
        { playerId: "a", standing: 2 },
        { playerId: "b", standing: 1 },
        { playerId: "c", standing: 1 },
      ],
      5,
      { a: 3, b: 2, c: 0 },
    );
    assert.deepEqual(second.map((share) => share.payout), [5, 0, 0]);
    assert.deepEqual(second.map((share) => share.rank), [1, 2, 2]);
    assert.equal(second.reduce((sum, share) => sum + share.payout, 0), 5);
  });

  it("uses the average place weight for a tie and still conserves the pot", () => {
    const shares = splitPot(
      [
        { playerId: "a", standing: 10 },
        { playerId: "b", standing: 10 },
        { playerId: "c", standing: 8 },
        { playerId: "d", standing: 6 },
        { playerId: "e", standing: 4 },
        { playerId: "f", standing: 2 },
      ],
      18,
    );
    assert.deepEqual(shares.map((share) => ({ id: share.playerId, payout: share.payout, rank: share.rank })), [
      { id: "a", payout: 8, rank: 1 },
      { id: "b", payout: 8, rank: 1 },
      { id: "c", payout: 2, rank: 3 },
      { id: "d", payout: 0, rank: 4 },
      { id: "e", payout: 0, rank: 5 },
      { id: "f", payout: 0, rank: 6 },
    ]);

    const everyone = splitPot(
      ["a", "b", "c", "d", "e", "f"].map((playerId) => ({ playerId, standing: 0 })),
      18,
    );
    assert.deepEqual(everyone.map((share) => share.payout), [3, 3, 3, 3, 3, 3]);
    assert.equal(splitPot(distinctPlacements(4), 0).every((share) => share.payout === 0), true);
  });

  it("pays the exact share when every remainder is 0", () => {
    const tied = splitPot(
      [
        { playerId: "a", standing: 1 },
        { playerId: "b", standing: 1 },
        { playerId: "c", standing: 1 },
      ],
      6,
    );
    assert.deepEqual(tied.map((share) => share.payout), [2, 2, 2]);
    assert.equal(tied.reduce((sum, share) => sum + share.payout, 0), 6);

    // Weights 100 and 0. Pot 5 goes entirely to 1st, and both remainders are 0.
    const distinct = splitPot(distinctPlacements(2), 5);
    assert.deepEqual(distinct.map((share) => share.payout), [5, 0]);
    assert.equal(distinct.reduce((sum, share) => sum + share.payout, 0), 5);
  });

  it("weights the share by the stake and pays 0 to a player who staked 0", () => {
    for (const count of [1, 2, 5, 6, 8, 12]) {
      const stakes: Record<string, number> = {};
      for (let index = 1; index <= count; index += 1) stakes[`p${index}`] = 3;
      const shares = splitPot(distinctPlacements(count), count * 3, stakes);
      assert.deepEqual(shares.map((share) => share.payout), RANK_TABLE[count], `${count} equal stakes`);
      assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), count * 3);
    }

    const mixed = splitPot(
      [
        { playerId: "a", standing: 4 },
        { playerId: "b", standing: 3 },
        { playerId: "c", standing: 2 },
        { playerId: "d", standing: 1 },
      ],
      6,
      { a: 3, b: 2, c: 1, d: 0 },
    );
    assert.deepEqual(mixed.map((share) => share.payout), [5, 1, 0, 0]);
    assert.equal(mixed.reduce((sum, share) => sum + share.payout, 0), 6);

    const tied = splitPot(
      [
        { playerId: "a", standing: 5 },
        { playerId: "b", standing: 5 },
        { playerId: "c", standing: 1 },
      ],
      7,
      { a: 3, b: 1, c: 3 },
    );
    assert.deepEqual(tied.map((share) => ({ id: share.playerId, payout: share.payout, rank: share.rank })), [
      { id: "a", payout: 5, rank: 1 },
      { id: "b", payout: 2, rank: 1 },
      { id: "c", payout: 0, rank: 3 },
    ]);
    // A worse place who staked more can still be paid as much as a better place.
    const skewed = splitPot(
      [
        { playerId: "a", standing: 3 },
        { playerId: "b", standing: 2 },
        { playerId: "c", standing: 1 },
      ],
      10,
      { a: 1, b: 3, c: 1 },
    );
    assert.deepEqual(skewed.map((share) => share.payout), [5, 5, 0]);
    assert.equal(skewed.reduce((sum, share) => sum + share.payout, 0), 10);
    assert.equal(tied.reduce((sum, share) => sum + share.payout, 0), 7);

    const none = splitPot(distinctPlacements(3), 0, { p1: 0, p2: 0, p3: 0 });
    assert.deepEqual(none.map((share) => share.payout), [0, 0, 0]);
  });

  it("pays a tied 2-stake and 1-stake 1 each from pot 2 in either seat order", () => {
    const stake2First = splitPot(
      [
        { playerId: "a", standing: 1 },
        { playerId: "b", standing: 1 },
      ],
      2,
      { a: 2, b: 1 },
    );
    const stake1First = splitPot(
      [
        { playerId: "b", standing: 1 },
        { playerId: "a", standing: 1 },
      ],
      2,
      { a: 2, b: 1 },
    );
    // Both seats share the average Top-Heavy weight 50. Shares of pot 2 are
    // 4/3 and 2/3, so the stake of 1 has the larger remainder and takes the
    // leftover coin in both orders.
    assert.deepEqual(stake2First.map((share) => share.payout), [1, 1]);
    assert.deepEqual(stake1First.map((share) => share.payout), [1, 1]);
    assert.deepEqual(stake2First.map((share) => share.playerId), ["a", "b"]);
    assert.deepEqual(stake1First.map((share) => share.playerId), ["b", "a"]);
    assert.equal(stake2First.reduce((sum, share) => sum + share.payout, 0), 2);
    assert.equal(stake1First.reduce((sum, share) => sum + share.payout, 0), 2);
  });

  it("pays the eight-player board by largest remainder inside the tie", () => {
    const standings = [3, 10, 7, 5, 10, 10, 2, 10];
    const placements = standings.map((standing, index) => ({ playerId: `p${index}`, standing }));
    const stakes = { p0: 0, p1: 3, p2: 0, p3: 0, p4: 3, p5: 3, p6: 3, p7: 2 };
    const shares = splitPot(placements, 5, stakes);
    const byId = Object.fromEntries(shares.map((share) => [share.playerId, share.payout]));
    // Tied top is p1, p4, p5 (stake 3) and p7 (stake 2). Floors are 1, 1, 1, 0.
    // p7 has the largest remainder and takes one coin. The other goes to p1,
    // the earliest stake-3 leader. p6 staked 3 in last and is not reached.
    assert.deepEqual(placements.map((placement) => byId[placement.playerId]), [0, 2, 0, 0, 1, 1, 0, 1]);
    assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), 5);
  });

  it("keeps equal-stake tied leaders within 1 across random boards", () => {
    let seed = 0x6d2b79f5;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let trial = 0; trial < 20000; trial += 1) {
      const count = 2 + Math.floor(rand() * 11);
      const placements = Array.from({ length: count }, (_, index) => ({
        playerId: `p${index}`,
        standing: Math.floor(rand() * 16),
      }));
      const pot = Math.floor(rand() * 40);
      const stake = 1 + Math.floor(rand() * 3);
      const stakes: Record<string, number> = {};
      for (const placement of placements) stakes[placement.playerId] = stake;
      for (const shares of [splitPot(placements, pot), splitPot(placements, pot, stakes)]) {
        const top = Math.max(...placements.map((placement) => placement.standing));
        const topIds = new Set(
          placements.filter((placement) => placement.standing === top).map((placement) => placement.playerId),
        );
        const pays = shares.filter((share) => topIds.has(share.playerId)).map((share) => share.payout);
        const gap = Math.max(...pays) - Math.min(...pays);
        assert.ok(
          gap <= 1,
          `trial ${trial} standings ${placements.map((placement) => placement.standing).join(",")} pot ${pot} stake ${stake} pays ${shares.map((share) => share.payout).join(",")}`,
        );
        assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), pot);
      }
    }
  });

  it("pays out exactly the pot when stakes differ", () => {
    let seed = 0x6d2b79f6;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let trial = 0; trial < 20000; trial += 1) {
      const count = 2 + Math.floor(rand() * 11);
      const placements = Array.from({ length: count }, (_, index) => ({
        playerId: `p${index}`,
        standing: Math.floor(rand() * 16),
      }));
      const pot = Math.floor(rand() * 40);
      const stakes: Record<string, number> = {};
      // A board whose positive-weight seats all staked 0 has no weight to
      // divide, so redraw until a paid rank staked. The payouts of that board
      // add up to the pot.
      do {
        for (const placement of placements) stakes[placement.playerId] = Math.floor(rand() * 4);
      } while (!hasPositiveWeightStake(placements, stakes));
      const shares = splitPot(placements, pot, stakes);
      assert.equal(
        shares.reduce((sum, share) => sum + share.payout, 0),
        pot,
        `trial ${trial} standings ${placements.map((placement) => placement.standing).join(",")} pot ${pot} stakes ${placements.map((placement) => stakes[placement.playerId]).join(",")} pays ${shares.map((share) => share.payout).join(",")}`,
      );
    }
  });

  it("preserves payouts when tied seats move, except an exact-remainder cohort", () => {
    let seed = 0x6d2b79f7;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let trial = 0; trial < 5000; trial += 1) {
      const count = 2 + Math.floor(rand() * 11);
      const placements = Array.from({ length: count }, (_, index) => ({
        playerId: `p${index}`,
        standing: Math.floor(rand() * 16),
      }));
      const pot = Math.floor(rand() * 40);
      const stakes: Record<string, number> = {};
      for (const placement of placements) stakes[placement.playerId] = Math.floor(rand() * 4);
      const before = payoutsById(splitPot(placements, pot, stakes));
      const permuted = permuteTiedSeats(placements, rand);
      const after = payoutsById(splitPot(permuted, pot, stakes));
      const parts = integerShares(placements, pot, stakes);
      const stakeTotal = Object.values(stakes).reduce((sum, stake) => sum + stake, 0);
      const detail = `trial ${trial} standings ${placements.map((entry) => entry.standing).join(",")} pot ${pot} stakes ${placements.map((entry) => stakes[entry.playerId]).join(",")}`;
      if (hasPositiveWeightStake(placements, stakes)) {
        assert.equal(Object.values(before).reduce((sum, payout) => sum + payout, 0), pot, `${detail} sum`);
        assert.equal(Object.values(after).reduce((sum, payout) => sum + payout, 0), pot, `${detail} permuted sum`);
      } else if (stakeTotal > 0) {
        assert.equal(Object.values(before).reduce((sum, payout) => sum + payout, 0), 0, `${detail} unpaid ranks`);
      }
      const byStanding = new Map<number, typeof placements>();
      for (const placement of placements) {
        const group = byStanding.get(placement.standing) ?? [];
        group.push(placement);
        byStanding.set(placement.standing, group);
      }
      for (const group of byStanding.values()) {
        const cohorts = new Map<number, string[]>();
        for (const placement of group) {
          if (stakes[placement.playerId] <= 0) continue;
          const remainder = parts.get(placement.playerId)?.remainder ?? 0;
          const ids = cohorts.get(remainder) ?? [];
          ids.push(placement.playerId);
          cohorts.set(remainder, ids);
        }
        const inCohort = new Set<string>();
        for (const ids of cohorts.values()) {
          if (ids.length < 2) continue;
          ids.forEach((id) => inCohort.add(id));
          const extras = (payouts: Record<string, number>) => ids
            .map((id) => payouts[id] - (parts.get(id)?.floor ?? 0))
            .sort((left, right) => left - right)
            .join(",");
          assert.equal(extras(after), extras(before), `${detail} cohort ${ids.join("+")}`);
        }
        for (const placement of group) {
          if (inCohort.has(placement.playerId)) continue;
          assert.equal(after[placement.playerId], before[placement.playerId], `${detail} ${placement.playerId}`);
        }
      }
    }
  });

  it("keeps rank payouts monotone, tied within 1, and equal to the pot", () => {
    const patterns = ["distinct", "all-tie", "top-tie", "middle-tie", "last-tie", "pairs", "random"] as const;
    let seed = 0xc0ffee;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let count = 1; count <= 12; count += 1) {
      for (const pattern of patterns) {
        const placements = placementsFor(count, pattern, rand);
        for (const pot of [0, 1, count, count * 3, count * 3 + 1, 17, 36]) {
          const equalStakes: Record<string, number> = {};
          for (const placement of placements) equalStakes[placement.playerId] = 3;
          for (const stakes of [undefined, equalStakes]) {
            const shares = splitPot(placements, pot, stakes);
            const mode = stakes ? "stake-3" : "rank";
            const label = `n=${count} ${pattern} pot=${pot} ${mode} standings=${placements.map((entry) => entry.standing).join(",")}`;
            assertRankSplit(shares, pot, label);
          }
        }
      }
    }
  });
});

function placementsFor(
  count: number,
  pattern: "distinct" | "all-tie" | "top-tie" | "middle-tie" | "last-tie" | "pairs" | "random",
  rand: () => number,
): Array<{ playerId: string; standing: number }> {
  return Array.from({ length: count }, (_, index) => {
    let standing = count - index;
    if (pattern === "all-tie") standing = 0;
    else if (pattern === "top-tie") standing = index < 2 ? count : count - index;
    else if (pattern === "last-tie") standing = index >= count - 2 ? 0 : count - index;
    else if (pattern === "middle-tie") {
      const mid = Math.floor(count / 2);
      standing = index === mid || index === mid - 1 ? 1 : count - index;
    } else if (pattern === "pairs") standing = count - (index - (index % 2));
    else if (pattern === "random") standing = Math.floor(rand() * (count + 1));
    return { playerId: `p${index}`, standing };
  });
}

function assertRankSplit(
  shares: readonly { rank: number; payout: number }[],
  pot: number,
  label: string,
): void {
  assert.equal(shares.reduce((sum, share) => sum + share.payout, 0), pot, `${label} sum`);
  const byRank = new Map<number, number[]>();
  for (const share of shares) {
    assert.equal(Number.isInteger(share.payout), true, `${label} integer`);
    assert.ok(share.payout >= 0, `${label} non-negative`);
    const pays = byRank.get(share.rank) ?? [];
    pays.push(share.payout);
    byRank.set(share.rank, pays);
  }
  const ranks = [...byRank.keys()].sort((left, right) => left - right);
  for (let index = 0; index < ranks.length; index += 1) {
    const pays = byRank.get(ranks[index]) ?? [];
    const gap = Math.max(...pays) - Math.min(...pays);
    assert.ok(gap <= 1, `${label} rank ${ranks[index]} pays ${pays.join(",")}`);
    for (let worseIndex = index + 1; worseIndex < ranks.length; worseIndex += 1) {
      const worse = byRank.get(ranks[worseIndex]) ?? [];
      assert.ok(
        Math.min(...pays) >= Math.max(...worse),
        `${label} rank ${ranks[index]} (${pays.join(",")}) below rank ${ranks[worseIndex]} (${worse.join(",")})`,
      );
    }
  }
}

function payoutsById(shares: readonly { playerId: string; payout: number }[]): Record<string, number> {
  return Object.fromEntries(shares.map((share) => [share.playerId, share.payout]));
}

function permuteTiedSeats(
  placements: readonly { playerId: string; standing: number }[],
  rand: () => number,
): Array<{ playerId: string; standing: number }> {
  const next = placements.map((placement) => ({ ...placement }));
  const groups = new Map<number, number[]>();
  next.forEach((placement, index) => {
    const seats = groups.get(placement.standing) ?? [];
    seats.push(index);
    groups.set(placement.standing, seats);
  });
  for (const seats of groups.values()) {
    for (let cursor = seats.length - 1; cursor > 0; cursor -= 1) {
      const swap = Math.floor(rand() * (cursor + 1));
      const left = seats[cursor];
      const right = seats[swap];
      const hold = next[left];
      next[left] = next[right];
      next[right] = hold;
    }
  }
  return next;
}

/** Floor and remainder from the initial stake-weighted split. Seat order inside a tie does not change either. */
function integerShares(
  placements: readonly { playerId: string; standing: number }[],
  pot: number,
  stakes: Readonly<Record<string, number>>,
): Map<string, { floor: number; remainder: number }> {
  const shares = new Map<string, { floor: number; remainder: number }>();
  const n = placements.length;
  const safePot = Number.isFinite(pot) ? Math.max(0, Math.floor(pot)) : 0;
  const ordered = placements.map((placement, order) => ({
    playerId: placement.playerId,
    standing: placement.standing,
    order,
    stake: Math.max(0, Math.floor(stakes[placement.playerId] ?? 0)),
  }));
  ordered.sort((a, b) => {
    if (a.standing !== b.standing) return b.standing - a.standing;
    return a.order - b.order;
  });
  const members: Array<{ playerId: string; stake: number; weightNum: number; weightDen: number }> = [];
  const weights = placeWeights(n);
  let index = 0;
  while (index < ordered.length) {
    let end = index + 1;
    while (end < ordered.length && ordered[end].standing === ordered[index].standing) end += 1;
    const rank = index + 1;
    const groupSize = end - index;
    let weightSum = 0;
    for (let offset = 0; offset < groupSize; offset += 1) {
      weightSum += weights[rank + offset - 1] ?? 0;
    }
    const divisor = gcdInt(weightSum, groupSize);
    for (let cursor = index; cursor < end; cursor += 1) {
      members.push({
        playerId: ordered[cursor].playerId,
        stake: ordered[cursor].stake,
        weightNum: weightSum / divisor,
        weightDen: groupSize / divisor,
      });
    }
    index = end;
  }
  const scale = members.reduce((acc, member) => lcmInt(acc, member.weightDen), 1);
  const scaledWeight = members.map((member) => member.stake * member.weightNum * (scale / member.weightDen));
  const weightTotal = scaledWeight.reduce((sum, value) => sum + value, 0);
  members.forEach((member, memberIndex) => {
    const numerator = safePot * scaledWeight[memberIndex];
    shares.set(member.playerId, {
      floor: weightTotal === 0 || safePot === 0 ? 0 : Math.floor(numerator / weightTotal),
      remainder: weightTotal === 0 || safePot === 0 ? 0 : numerator % weightTotal,
    });
  });
  return shares;
}

function hasPositiveWeightStake(
  placements: readonly { playerId: string; standing: number }[],
  stakes: Readonly<Record<string, number>>,
): boolean {
  const ordered = placements
    .map((placement, order) => ({ ...placement, order }))
    .sort((left, right) => {
      if (left.standing !== right.standing) return right.standing - left.standing;
      return left.order - right.order;
    });
  const weights = placeWeights(placements.length);
  let index = 0;
  while (index < ordered.length) {
    let end = index + 1;
    while (end < ordered.length && ordered[end].standing === ordered[index].standing) end += 1;
    let weightSum = 0;
    for (let offset = 0; offset < end - index; offset += 1) {
      weightSum += weights[index + offset] ?? 0;
    }
    if (weightSum > 0) {
      for (let cursor = index; cursor < end; cursor += 1) {
        if ((stakes[ordered[cursor].playerId] ?? 0) > 0) return true;
      }
    }
    index = end;
  }
  return false;
}

function gcdInt(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function lcmInt(a: number, b: number): number {
  return (a / gcdInt(a, b)) * b;
}

describe("betting round resolution", () => {
  it("pays the 6-player example, skips +3, and still hands out drinks", () => {
    const { room, broadcasts } = bootRoom();
    const scores = [60, 50, 40, 30, 20, 10];
    const ids = ["a", "b", "c", "d", "e", "f"];
    ids.forEach((id, index) => {
      addPlayer(room, id, { score: 9, host: index === 0 });
      room.state.players.get(id)!.gameScore = scores[index];
    });
    room.state.roundCount = 9;
    room.state.totalRounds = 10;

    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.isBettingRound, true);
    assert.equal(room.state.bettingPot, 18);
    assert.equal(room.state.selectedPlayers.length, 6);

    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const expected: Record<number, number> = { 60: 11, 50: 5, 40: 2, 30: 0, 20: 0, 10: 0 };
    let payoutSum = 0;
    for (const id of ids) {
      const player = room.state.players.get(id)!;
      const payout = expected[player.gameScore];
      payoutSum += player.betPayout;
      assert.equal(player.betPayout, payout, id);
      assert.equal(player.score, 9 - 3 + payout, id);
      assert.equal(player.betNet, payout - 3, id);
      assert.equal(player.drinks, player.gameScore === 60 ? 0 : 1, id);
    }
    assert.equal(payoutSum, 18);
    assert.equal(room.state.players.get("a")?.score, 17);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.pot, 18);
    assert.equal(paid.refunded, false);

    room.startResolutionPhase();
    assert.equal(room.state.players.get("a")?.score, 17, "resolution does not add the normal +3");
    leaveResolution(room, room.clients as unknown as FakeClient[]);
    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.roundCount, 10);
    const podium = room.state.podium.toArray().map((entry) => ({
      place: entry.place,
      playerId: entry.playerId,
      score: entry.score,
    }));
    assert.equal(podium[0].score, 17);
    assert.ok(podium.every((entry) => entry.score !== 12));
  });

  it("shares a tied placement and doubles the pot share for the player holding Double Points", () => {
    const { room } = bootRoom();
    addPlayer(room, "ada", { score: 10, host: true });
    addPlayer(room, "bea", { score: 10 });
    addPlayer(room, "cal", { score: 10 });
    addPlayer(room, "dee", { score: 10 });
    addPlayer(room, "eve", { score: 10 });
    addPlayer(room, "fin", { score: 10 });
    room.state.roundCount = 4;
    const gameScores: Record<string, number> = { ada: 10, bea: 10, cal: 8, dee: 6, eve: 4, fin: 2 };
    for (const [id, gameScore] of Object.entries(gameScores)) {
      const player = room.state.players.get(id)!;
      player.gameScore = gameScore;
    }
    room.state.players.get("ada")!.activeEffects = JSON.stringify({ doublePoints: true });
    room.state.players.get("bea")!.activeEffects = JSON.stringify({ doublePoints: true });

    room.startWheelPhase();
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    room.startResolutionPhase();

    const byScore = (gameScore: number) => {
      const found = [...room.state.players.values()].filter((player) => player.gameScore === gameScore);
      return found.map((player) => player.betPayout).sort((a, b) => b - a);
    };
    assert.deepEqual(byScore(10), [16, 16]);
    assert.deepEqual(byScore(8), [2]);
    assert.deepEqual(byScore(6), [0]);
    assert.deepEqual(byScore(4), [0]);
    assert.deepEqual(byScore(2), [0]);
    for (const id of ["ada", "bea"]) {
      const player = room.state.players.get(id)!;
      assert.equal(player.score, 10 - 3 + 16, `${id} gets 2x the pot share and no extra +3`);
      assert.equal(player.betNet, 16 - 3);
      assert.equal(player.drinks, 0);
      assert.equal(player.activeEffects, "");
    }
    assert.equal(room.state.players.get("cal")?.drinks, 1);
  });

  it("refunds every wager when nobody scores, and still applies the drinks", () => {
    const { room, broadcasts } = bootRoom();
    for (const id of ["ada", "bea", "cal"]) {
      addPlayer(room, id, { score: 4, host: id === "ada" });
    }
    room.state.roundCount = 14;
    room.startWheelPhase();
    assert.equal(room.state.bettingPot, 9);
    assert.equal(room.state.players.get("ada")?.score, 1);

    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    for (const id of ["ada", "bea", "cal"]) {
      const player = room.state.players.get(id)!;
      assert.equal(player.score, 4, id);
      assert.equal(player.betWager, 3, id);
      assert.equal(player.betPayout, 3, id);
      assert.equal(player.betNet, 0, id);
      assert.equal(player.betRank, 1, id);
      assert.equal(player.drinks, 1, id);
    }
    assert.equal(room.state.bettingRefunded, true);
    assert.equal(room.state.bettingPot, 9);
    assert.deepEqual(room.state.lastWinners.toArray(), []);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "no-action");
    assert.equal(paid.refunded, true);
    assert.equal(paid.payouts.every((entry) => entry.net === 0 && entry.rank === 1), true);
  });

  it("ranks Hot Potato survivors above the holder and does not also pay +3", () => {
    const { room } = bootRoom();
    for (const id of ["ada", "bea", "cal"]) {
      addPlayer(room, id, { score: 6, host: id === "ada" });
    }
    room.state.roundCount = 4;
    room.startWheelPhase();
    const holderJson = JSON.stringify({ potatoHolderId: "bea", passCount: 2 });
    room.state.selectedPlayers.forEach((id) => {
      room.state.players.get(id)!.gameData = holderJson;
    });
    room.activeGame = new HotPotato();
    room.applyActiveGameResult();

    // Survivors tie for 1st (Top-Heavy weights 75 and 25, average 50). Holder is last (weight 0).
    // Pot 9 → 5, 4, 0. The leftover coin goes to the earlier survivor. The old +3 is not added on top.
    const ada = room.state.players.get("ada")!;
    const cal = room.state.players.get("cal")!;
    const survivorPays = [ada.betPayout, cal.betPayout].sort((left, right) => right - left);
    assert.deepEqual(survivorPays, [5, 4]);
    assert.equal(ada.score, 6 - ada.betWager + ada.betPayout);
    assert.equal(cal.score, 6 - cal.betWager + cal.betPayout);
    assert.equal(ada.drinks, 0);
    assert.equal(cal.drinks, 0);
    assert.equal(room.state.players.get("bea")?.betPayout, 0);
    assert.equal(room.state.players.get("bea")?.score, 3);
    assert.equal(room.state.players.get("bea")?.drinks, 1);
    assert.equal(room.state.players.get("bea")?.betRank, 3);
    assert.equal(
      (room.state.players.get("ada")?.betPayout ?? 0) + (room.state.players.get("cal")?.betPayout ?? 0) + (room.state.players.get("bea")?.betPayout ?? 0),
      9,
    );
  });

  it("splits a Screen Painting coverage tie even though only the earliest player would have scored +3", () => {
    const { room } = bootRoom();
    for (const id of ["ada", "bea", "cal"]) {
      addPlayer(room, id, { score: 5, host: id === "ada" });
    }
    room.state.roundCount = 4;
    room.startWheelPhase();
    room.state.currentCategory = "Screen Painting";
    room.state.selectedPlayers.forEach((id) => {
      room.state.players.get(id)!.gameScore = 40;
    });
    room.activeGame = new ScreenPainting();
    room.applyActiveGameResult();

    const players = ["ada", "bea", "cal"].map((id) => room.state.players.get(id)!);
    assert.deepEqual(players.map((player) => player.betPayout), [3, 3, 3]);
    assert.deepEqual(players.map((player) => player.score), [5, 5, 5]);
    assert.equal(room.state.lastWinners.length, 1);
    for (const player of players) {
      assert.equal(player.drinks, 0, "a tie for the top score does not drink");
    }
  });

  it("ranks Math and Trivia from the timeline, not a missing leaderboard", () => {
    for (const Game of [MathProblem, Trivia]) {
      const { room } = bootRoom();
      const answers = [5, 3, 1, 0];
      ["ada", "bea", "cal", "dee"].forEach((id, index) => {
        addPlayer(room, id, { score: 10, host: index === 0 });
        room.state.players.get(id)!.gameScore = answers[index];
      });
      room.state.roundCount = 4;
      room.startWheelPhase();
      room.state.currentCategory = Game === MathProblem ? "Math Problem" : "Trivia";
      room.activeGame = new Game();
      room.applyActiveGameResult();
      const expected = [8, 4, 0, 0];
      ["ada", "bea", "cal", "dee"].forEach((id, index) => {
        const player = room.state.players.get(id)!;
        assert.equal(player.betPayout, expected[index], id);
        assert.equal(player.score, 10 - 3 + expected[index], id);
        assert.equal(player.drinks, index === 0 ? 0 : 1, id);
      });
    }
  });

  it("still pays +3 on a round that is not a multiple of 5", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 10, host: true });
    addPlayer(room, "bea", { score: 10 });
    room.state.roundCount = 3;
    room.state.players.get("ada")!.gameScore = 5;
    room.state.players.get("bea")!.gameScore = 1;
    room.startWheelPhase();
    assert.equal(room.state.isBettingRound, false);
    assert.equal(room.state.bettingPot, 0);
    assert.equal(room.state.players.get("ada")?.betWager, 0);
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    assert.equal(room.state.players.get("ada")?.score, 13);
    assert.equal(room.state.players.get("bea")?.score, 10);
    assert.equal(room.state.players.get("bea")?.drinks, 1);
    assert.equal(events(broadcasts, BETTING_ROUND_EVENT).length, 0);
    assert.equal(events(broadcasts, BETTING_PAYOUT_EVENT).length, 0);
  });
});

function assertNoActionRefund(
  room: LobbyRoom,
  broadcasts: Broadcast[],
  startingScores: Record<string, number>,
): void {
  const paid = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
  assert.equal(paid.length, 1);
  assert.equal(paid[0].reason, "no-action");
  assert.equal(paid[0].refunded, true);
  assert.equal(room.state.bettingRefunded, true);
  assert.deepEqual(room.state.lastWinners.toArray(), []);
  for (const [id, score] of Object.entries(startingScores)) {
    const player = room.state.players.get(id)!;
    assert.equal(player.score, score, `${id} gets their own wager back`);
    assert.equal(player.betPayout, player.betWager, id);
    assert.equal(player.betNet, 0, id);
    assert.equal(player.drinks, 1, id);
  }
  assert.deepEqual(
    paid[0].payouts.map((entry) => entry.payout).sort((a, b) => a - b),
    Object.keys(startingScores).map((id) => room.state.players.get(id)!.betWager).sort((a, b) => a - b),
  );
}

describe("no-action betting refunds", () => {
  it("refunds every stake when nobody scores, across table sizes", () => {
    const tables = [
      [0, 0],
      [1, 2, 3],
      [9, 9, 9, 9],
      [0, 1, 3, 8],
      [4, 4, 0, 2, 9, 1],
      [3, 3, 3, 3, 3, 3, 3, 3],
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    ];
    for (const scores of tables) {
      const { room, broadcasts } = bootRoom();
      scores.forEach((score, index) => {
        addPlayer(room, `p${index}`, { score, host: index === 0 });
      });
      room.state.roundCount = 4;
      assert.equal(room.startWheelPhase(), true, `${scores.length} players`);
      const pot = scores.reduce((sum, score) => sum + wagerForPoints(score), 0);
      assert.equal(room.state.bettingPot, pot, `${scores.length} players`);
      room.state.currentCategory = "Tapping Race";
      room.activeGame = new TappingRace();
      room.applyActiveGameResult();
      assert.equal(room.state.bettingRefunded, true, `${scores.length} players`);
      for (let index = 0; index < scores.length; index += 1) {
        const player = room.state.players.get(`p${index}`)!;
        assert.equal(player.score, scores[index], `p${index} of ${scores.length}`);
        assert.equal(player.betNet, 0, `p${index}`);
        assert.equal(player.betPayout, player.betWager, `p${index}`);
        assert.equal(player.betRank, 1, `p${index}`);
        assert.equal(player.drinks, 1, `p${index}`);
      }
      const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
      assert.equal(paid.reason, "no-action");
      assert.equal(paid.refunded, true);
      assert.equal(paid.payouts.reduce((sum, entry) => sum + entry.payout, 0), pot);
    }
  });

  it("pays 4, 1, 0 by rank when only the winner cut and the other two tie, including a 0 wager", () => {
    const { room } = bootRoom();
    const ada = addPlayer(room, "ada", { score: 3, host: true });
    const bea = addPlayer(room, "bea", { score: 2 });
    const cal = addPlayer(room, "cal", { score: 0 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    const game = new LumberCut();
    game.onInit(room.state);
    game.onMessage(client(ada.sessionId), { action: "pull", side: "left" }, room.state);
    game.onMessage(client(ada.sessionId), { action: "pull", side: "right" }, room.state);
    room.activeGame = game;
    room.applyActiveGameResult();

    // Pot 5. Top-Heavy weights 75 for 1st and 12.5 for each tied 2nd.
    // Floors are 3, 0, 0. Ada takes the first leftover. The two tied 2nds
    // have the same remainder, so the earlier locked seat takes the last coin.
    // The wheel shuffle can put Bea or Cal first; Cal wagered 0 and still ranks.
    const adaPlayer = room.state.players.get("ada")!;
    const beaPlayer = room.state.players.get("bea")!;
    const calPlayer = room.state.players.get("cal")!;
    const lockOrder = room.state.selectedPlayers.toArray();
    const earlierTied = lockOrder.indexOf("bea") < lockOrder.indexOf("cal") ? beaPlayer : calPlayer;
    const laterTied = earlierTied === beaPlayer ? calPlayer : beaPlayer;
    const startingScore = (player: typeof beaPlayer) => (player.id === "bea" ? 2 : 0);

    assert.equal(adaPlayer.betPayout, 4);
    assert.equal(earlierTied.betPayout, 1);
    assert.equal(laterTied.betPayout, 0);
    assert.equal(adaPlayer.score, 3 - adaPlayer.betWager + adaPlayer.betPayout);
    assert.equal(earlierTied.score, startingScore(earlierTied) - earlierTied.betWager + earlierTied.betPayout);
    assert.equal(laterTied.score, startingScore(laterTied) - laterTied.betWager + laterTied.betPayout);
    assert.equal(calPlayer.betWager, 0);
    assert.equal(calPlayer.betNet, calPlayer.betPayout);
    assert.equal(adaPlayer.betRank, 1);
    assert.equal(beaPlayer.betRank, 2);
    assert.equal(calPlayer.betRank, 2);
    assert.equal(room.state.bettingPot, 5);
    assert.equal(room.state.bettingRefunded, false);
    assert.equal(adaPlayer.betPayout + beaPlayer.betPayout + calPlayer.betPayout, 5);
    assert.ok(bea.sessionId && cal.sessionId);
  });

  it("refunds a Lumber Cut where nobody cut", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 9, host: true });
    addPlayer(room, "bea", { score: 1 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    const game = new LumberCut();
    game.onInit(room.state);
    room.activeGame = game;
    room.applyActiveGameResult();

    assertNoActionRefund(room, broadcasts, { ada: 9, bea: 1 });
    assert.equal(room.state.players.get("ada")?.betRank, 1);
    assert.equal(room.state.players.get("bea")?.betRank, 1);
    const data = JSON.parse(room.state.players.get(room.state.selectedPlayers[0])!.gameData);
    assert.equal(data.teams.every((team: { pairs: number }) => team.pairs === 0), true);
  });

  it("refunds a Lumber Cut where the only pull never finishes a pair", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 9, host: true });
    addPlayer(room, "bea", { score: 1 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    const game = new LumberCut();
    game.onInit(room.state);
    const puller = room.state.selectedPlayers[0];
    game.onMessage(client(puller), { action: "pull", side: "left" }, room.state);
    room.activeGame = game;
    room.applyActiveGameResult();

    assertNoActionRefund(room, broadcasts, { ada: 9, bea: 1 });
    assert.equal(room.state.players.get("ada")?.betRank, 1);
    assert.equal(room.state.players.get("bea")?.betRank, 1);
    const data = JSON.parse(room.state.players.get(puller)!.gameData);
    assert.equal(data.teams.every((team: { pairs: number }) => team.pairs === 0), true);
  });

  it("refunds a Turbo point on a blank Math or Trivia board", () => {
    for (const Game of [MathProblem, Trivia]) {
      const { room, broadcasts } = bootRoom();
      addPlayer(room, "ada", { score: 9, host: true });
      addPlayer(room, "bea", { score: 1 });
      room.state.roundCount = 4;
      assert.equal(room.startWheelPhase(), true);
      room.state.currentCategory = Game === MathProblem ? "Math Problem" : "Trivia";
      room.state.players.get("ada")!.activeEffects = JSON.stringify({ turbo: true });
      room.activeGame = new Game();
      room.applyActiveGameResult();

      assertNoActionRefund(room, broadcasts, { ada: 9, bea: 1 });
      assert.equal(room.state.players.get("ada")?.betRank, 1);
      assert.equal(room.state.players.get("bea")?.betRank, 1);
      assert.equal(room.state.players.get("ada")?.gameScore, 0);
      assert.equal(room.state.players.get("bea")?.gameScore, 0);
    }
  });

  it("refunds a Simon Says timeout at round 0", () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { score: 9, host: true });
    addPlayer(room, "bea", { score: 1 });
    addPlayer(room, "cal", { score: 4 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    const ids = room.state.selectedPlayers.toArray();
    const script = JSON.stringify({
      winners: [],
      activePlayers: ids,
      currentRound: 1,
    });
    for (const id of ids) {
      const player = room.state.players.get(id)!;
      player.gameData = script;
      player.gameScore = 0;
    }
    room.activeGame = new SimonSays();
    room.applyActiveGameResult();

    assertNoActionRefund(room, broadcasts, { ada: 9, bea: 1, cal: 4 });
    for (const id of ["ada", "bea", "cal"]) assert.equal(room.state.players.get(id)?.betRank, 1, id);
    assert.deepEqual(room.state.lastLosers.toArray().slice().sort(), ["ada", "bea", "cal"]);
  });

  it("pays the last Simon Says player when everyone still has a zero score", async () => {
    const { room } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 0 });
    const bea = addPlayer(room, "bea", { score: 0 });
    const cal = addPlayer(room, "cal", { score: 0 });
    const dee = addPlayer(room, "dee", { score: 0 });
    room.state.roundCount = 0;
    assert.equal(room.forceWheelPhase("BR", "Simon Says", ["ada", "bea", "cal", "dee"]), true);
    await eliminateThenLeave(room, [ada, bea, cal, dee]);

    assert.deepEqual(room.state.lastWinners.toArray(), ["ada"]);
    assert.equal(room.state.players.get("ada")?.score, 3);
    assert.equal(room.state.players.get("ada")?.drinks, 0);
    assert.equal(room.state.players.get("cal")?.score, 0);
    assert.equal(room.state.players.get("cal")?.drinks, 1);
    assert.equal(room.state.bettingRefunded, false);
    assert.equal(room.state.bettingPot, 0);
  });

  it("does not refund a betting Simon Says round won by outlasting", async () => {
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 6 });
    const bea = addPlayer(room, "bea", { score: 6 });
    const cal = addPlayer(room, "cal", { score: 6 });
    const dee = addPlayer(room, "dee", { score: 6 });
    room.state.roundCount = 4;
    assert.equal(room.forceWheelPhase("BR", "Simon Says", ["ada", "bea", "cal", "dee"]), true);
    assert.equal(room.state.bettingPot, 12);
    await eliminateThenLeave(room, [ada, bea, cal, dee]);

    assert.deepEqual(room.state.lastWinners.toArray(), ["ada"]);
    assert.equal(room.state.bettingRefunded, false);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    assert.equal(paid.payouts.reduce((sum, entry) => sum + entry.payout, 0), 12);
    // Cal was knocked out at 0 rounds. The disconnect that ends the game must
    // rank that elimination under the survivor, the same as a normal knockout.
    assert.equal(room.state.players.get("ada")?.gameScore, 1);
    assert.equal(room.state.players.get("cal")?.gameScore, 0);
    assert.equal(room.state.players.get("ada")?.betRank, 1);
    assert.equal(room.state.players.get("cal")?.betRank, 2);
    assert.equal(room.state.players.get("ada")?.betPayout, 12);
    assert.equal(room.state.players.get("cal")?.betPayout, 0);
    assert.equal(room.state.players.get("ada")?.drinks, 0);
    assert.equal(room.state.players.get("cal")?.drinks, 1);
    assert.equal(room.state.players.get("ada")?.score, 15);
    assert.equal(room.state.players.get("cal")?.score, 3);
  });

  it("ranks a disconnect knockout strictly below the Simon Says survivor", async () => {
    const { room } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 6 });
    const bea = addPlayer(room, "bea", { score: 6 });
    const cal = addPlayer(room, "cal", { score: 6 });
    const dee = addPlayer(room, "dee", { score: 6 });
    room.state.roundCount = 4;
    assert.equal(room.forceWheelPhase("BR", "Simon Says", ["ada", "bea", "cal", "dee"]), true);
    await eliminateThenLeave(room, [ada, bea, cal, dee]);

    const survivor = room.state.players.get("ada")!;
    const eliminated = room.state.players.get("cal")!;
    assert.ok(survivor.betRank < eliminated.betRank);
    assert.ok(survivor.betPayout > eliminated.betPayout);
    assert.equal(survivor.drinks, 0);
    assert.equal(eliminated.drinks, 1);
    assert.equal(survivor.betPayout + eliminated.betPayout, 12);
    assert.equal(room.state.bettingRefunded, false);
  });
});

async function eliminateThenLeave(room: LobbyRoom, clients: FakeClient[]): Promise<void> {
  const [ada, bea, cal, dee] = clients;
  const game = new SimonSays();
  room.activeGame = game;
  room.state.phase = "playing";
  game.onInit(room.state);
  const holder = room.state.players.get(room.state.selectedPlayers[0])!;
  const watched = JSON.parse(holder.gameData);
  const wrong = ((watched.sequence[0] as number) + 1) % 4;
  await new Promise((resolve) => setTimeout(resolve, 1750 + 800 + 40));
  game.onMessage(client(cal.sessionId), { action: "tap", color: wrong }, room.state);
  room.state.phase = "playing";
  await room.onLeave(bea as unknown as Client, CloseCode.CONSENTED);
  await room.onLeave(dee as unknown as Client, CloseCode.CONSENTED);
  room.applyActiveGameResult();
  assert.equal(ada.sessionId, "ada");
}

describe("Battle Royale is forced", () => {
  it("rejects a Wild Card mode switch and still lets it pick the game", () => {
    const timers = useManualTimers();
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 9 });
    const bea = addPlayer(room, "bea", { score: 9 });
    const cal = addPlayer(room, "cal", { score: 9 });
    try {
      enterChart(room, [ada, bea, cal]);
      room.state.roundCount = 3;
      assert.equal(room.forceWheelPhase("1v1", "Trivia", ["ada", "bea"]), true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.currentCategory, "Trivia");
      assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
      assert.equal(room.state.players.get("ada")?.score, 9);
      assert.equal(room.state.bettingPot, 0);

      room.state.phase = "chart";
      room.state.roundCount = 4;
      const holder = room.state.players.get("cal")!;
      holder.cards.push("WILD CARD");
      emit(room, "use_card", cal, {
        cardId: "WILD CARD",
        category: "Trivia",
        type: "1v1",
        selectedPlayers: ["ada", "bea"],
      });
      const announced = broadcasts.filter((entry) => entry.type === "CardUsedEvent").pop();
      assert.equal((announced?.payload as { forcedBattleRoyale?: boolean }).forcedBattleRoyale, true);
      assert.match(String((announced?.payload as { message?: string }).message), /Battle Royale/);

      timers.flush();
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.currentCategory, "Trivia");
      assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
      assert.equal(room.state.bettingPot, 9);
      assert.equal(room.state.players.get("ada")?.score, 6);
      assert.equal(room.state.players.get("cal")?.score, 6);

      timers.flush();
      holder.cards.push("WILD CARD");
      emit(room, "use_card", cal, {
        cardId: "WILD CARD",
        category: "Cyclone",
        type: "2v2",
        selectedPlayers: ["ada", "bea"],
      });
      timers.flush();
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.currentCategory, "Cyclone");
      assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
      assert.equal(room.state.bettingPot, 9, "a replacement spin does not take the stake again");
      assert.equal(room.state.players.get("ada")?.score, 6);
      assert.equal(room.state.players.get("bea")?.score, 6);
      assert.equal(room.state.players.get("cal")?.score, 6);
    } finally {
      timers.restore();
    }
  });

  it("returns every stake when a betting round is aborted, so the replay charges once", async () => {
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 8 });
    const bea = addPlayer(room, "bea", { score: 8 });
    enterChart(room, [ada, bea]);
    playUnresolvedRounds(room, [ada, bea], 4);
    spin(room, [ada, bea]);
    assert.equal(room.state.roundCount, 4);
    assert.equal(room.state.players.get("ada")?.score, 5);
    assert.equal(room.state.bettingPot, 6);

    room.state.phase = "playing";
    await room.onLeave(bea as unknown as Client, CloseCode.CONSENTED);

    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.roundCount, 4);
    assert.equal(room.state.isBettingRound, true);
    assert.equal(room.state.bettingPot, 0);
    assert.equal(room.state.players.get("ada")?.score, 8);
    assert.equal(room.state.players.get("ada")?.betWager, 0);
    assert.equal(room.state.players.has("bea"), false);
    const refunds = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(refunds[refunds.length - 1].reason, "aborted");
    assert.equal(refunds[refunds.length - 1].refunded, true);

    const cal = addPlayer(room, "cal", { score: 8 });
    spin(room, [ada, cal]);
    assert.equal(room.state.roundCount, 4);
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.players.get("ada")?.score, 5);
    assert.equal(room.state.players.get("ada")?.betWager, 3);
    assert.equal(room.state.bettingPot, 6);
  });
});

describe("grace, abort, and non-betting rounds", () => {
  it("does not pay +3 for a non-betting Turbo point on a blank Math board", () => {
    const { room } = bootRoom();
    addPlayer(room, "ada", { score: 9, host: true });
    addPlayer(room, "bea", { score: 4 });
    room.state.roundCount = 3;
    room.startWheelPhase();
    assert.equal(room.state.isBettingRound, false);
    room.state.currentCategory = "Math Problem";
    room.state.players.get("ada")!.activeEffects = JSON.stringify({ turbo: true });
    room.activeGame = new MathProblem();
    room.applyActiveGameResult();
    assert.equal(room.state.players.get("ada")?.gameScore, 0);
    assert.equal(room.state.players.get("ada")?.score, 9);
    assert.equal(room.state.players.get("ada")?.drinks, 1);
    assert.equal(room.state.players.get("ada")?.betWager, 0);
    assert.equal(room.state.players.get("bea")?.score, 4);
    assert.equal(room.state.players.get("bea")?.drinks, 1);
    assert.equal(room.state.bettingPot, 0);
  });

  it("keeps a grace stake in the pot and does not stake or pay again on reconnect", async () => {
    const { room } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 9 });
    const bea = addPlayer(room, "bea", { score: 9 });
    const cal = addPlayer(room, "cal", { score: 9 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.bettingPot, 9);
    room.state.phase = "playing";

    const pending = beginGrace(room, cal);
    assert.equal(room.state.phase, "playing");
    assert.equal(room.state.players.get("cal")?.isConnected, false);
    assert.equal(room.state.players.has("cal"), true);
    assert.equal(room.state.players.get("cal")?.score, 6);
    assert.equal(room.state.players.get("cal")?.betWager, 3);
    assert.equal(room.state.bettingPot, 9);

    await finishGrace(room, cal, pending, true);
    assert.equal(room.state.players.get("cal")?.isConnected, true);
    assert.equal(room.state.players.get("cal")?.score, 6);
    assert.equal(room.state.players.get("cal")?.betWager, 3);
    assert.equal(room.state.bettingPot, 9);

    room.state.players.get("ada")!.gameScore = 5;
    room.state.players.get("bea")!.gameScore = 3;
    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const returned = room.state.players.get("cal")!;
    assert.equal(returned.betRank, 3);
    assert.equal(returned.betPayout, 0);
    assert.equal(returned.score, 6);
    assert.equal(returned.drinks, 1);
    assert.equal(
      ["ada", "bea", "cal"].reduce((sum, id) => sum + (room.state.players.get(id)?.betPayout ?? 0), 0),
      9,
    );
  });

  it("keeps a leaver's stake in a paid pot and pays it to the players still ranked", async () => {
    const { room } = bootRoom();
    addPlayer(room, "ada", { host: true, score: 9 });
    addPlayer(room, "bea", { score: 9 });
    const cal = addPlayer(room, "cal", { score: 9 });
    room.state.roundCount = 4;
    room.startWheelPhase();
    assert.equal(room.state.bettingPot, 9);
    room.state.phase = "playing";
    await room.onLeave(cal as unknown as Client, CloseCode.CONSENTED);
    assert.equal(room.state.players.has("cal"), false);
    assert.equal(room.state.bettingPot, 9);

    room.state.players.get("ada")!.gameScore = 8;
    room.state.players.get("bea")!.gameScore = 2;
    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    assert.equal(room.state.players.get("ada")?.betPayout, 9);
    assert.equal(room.state.players.get("ada")?.score, 15);
    assert.equal(room.state.players.get("bea")?.betPayout, 0);
    assert.equal(room.state.players.get("bea")?.score, 6);
    assert.equal(
      (room.state.players.get("ada")?.betPayout ?? 0) + (room.state.players.get("bea")?.betPayout ?? 0),
      9,
    );
  });

  it("refunds a leaver's stake to the remaining seats in proportion to what they staked", async () => {
    const { room } = bootRoom();
    addPlayer(room, "ada", { host: true, score: 9 });
    addPlayer(room, "bea", { score: 1 });
    const cal = addPlayer(room, "cal", { score: 9 });
    room.state.roundCount = 4;
    room.startWheelPhase();
    const lockOrder = room.state.selectedPlayers.toArray();
    assert.equal(room.state.bettingPot, 7);
    room.state.phase = "playing";
    await room.onLeave(cal as unknown as Client, CloseCode.CONSENTED);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const ada = room.state.players.get("ada")!;
    const bea = room.state.players.get("bea")!;
    assert.equal(room.state.bettingRefunded, true);
    assert.equal(room.state.bettingPot, 7);
    assert.equal(ada.betPayout, 5);
    assert.equal(bea.betPayout, 2);
    assert.equal(ada.score, 11);
    assert.equal(bea.score, 2);
    assert.equal(ada.drinks, 1);
    assert.equal(bea.drinks, 1);
    assert.ok(lockOrder.includes("ada") && lockOrder.includes("bea"));
  });

  it("splits a leaver's stake equally when everyone left behind staked 0", async () => {
    const { room } = bootRoom();
    addPlayer(room, "ada", { host: true, score: 0 });
    addPlayer(room, "bea", { score: 0 });
    const cal = addPlayer(room, "cal", { score: 5 });
    room.state.roundCount = 4;
    room.startWheelPhase();
    const remaining = room.state.selectedPlayers.toArray().filter((id) => id !== "cal");
    assert.equal(room.state.bettingPot, 3);
    room.state.phase = "playing";
    await room.onLeave(cal as unknown as Client, CloseCode.CONSENTED);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const first = room.state.players.get(remaining[0])!;
    const second = room.state.players.get(remaining[1])!;
    assert.equal(first.betPayout, 2);
    assert.equal(second.betPayout, 1);
    assert.equal(first.score, 2);
    assert.equal(second.score, 1);
    assert.equal(first.betPayout + second.betPayout, 3);
    assert.equal(room.state.bettingPot, 3);
    assert.equal(room.state.bettingRefunded, true);
    assert.equal(first.betRank, 1);
    assert.equal(second.betRank, 1);
  });

  it("pays a leaver's pot by rank when everyone left behind staked 0", async () => {
    const { room, broadcasts } = bootRoom();
    addPlayer(room, "ada", { host: true, score: 0 });
    addPlayer(room, "bea", { score: 0 });
    addPlayer(room, "cal", { score: 0 });
    const dee = addPlayer(room, "dee", { score: 9 });
    room.state.roundCount = 4;
    room.startWheelPhase();
    assert.equal(room.state.bettingPot, 3);
    room.state.phase = "playing";
    await room.onLeave(dee as unknown as Client, CloseCode.CONSENTED);

    room.state.players.get("ada")!.gameScore = 1;
    room.state.players.get("bea")!.gameScore = 5;
    room.state.players.get("cal")!.gameScore = 3;
    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const ada = room.state.players.get("ada")!;
    const bea = room.state.players.get("bea")!;
    const cal = room.state.players.get("cal")!;
    assert.equal(room.state.bettingRefunded, false);
    assert.equal(bea.betRank, 1);
    assert.equal(cal.betRank, 2);
    assert.equal(ada.betRank, 3);
    assert.equal(bea.betPayout, 2);
    assert.equal(cal.betPayout, 1);
    assert.equal(ada.betPayout, 0);
    assert.equal(bea.score, 2);
    assert.equal(cal.score, 1);
    assert.equal(ada.score, 0);
    assert.equal(ada.betPayout + bea.betPayout + cal.betPayout, 3);
    assert.equal(room.state.bettingPot, 3);
    assert.equal(bea.drinks, 0);
    assert.equal(cal.drinks, 1);
    assert.equal(ada.drinks, 1);
    const hosts = [...room.state.players.values()].filter((player) => player.isHost && player.isConnected);
    assert.equal(hosts.length, 1);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "payout");
    assert.equal(paid.refunded, false);
    assert.deepEqual(
      paid.payouts.map((entry) => entry.rank),
      paid.payouts.map((entry) => room.state.players.get(entry.playerId)!.betRank),
    );
  });

  it("resets a settled pot on abort so the replay stakes from the scores already paid", async () => {
    const { room } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 9 });
    const bea = addPlayer(room, "bea", { score: 9 });
    room.state.roundCount = 4;
    room.startWheelPhase();
    room.state.players.get("ada")!.gameScore = 4;
    room.state.players.get("bea")!.gameScore = 1;
    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    assert.equal(room.state.players.get("ada")?.score, 12);
    assert.equal(room.state.players.get("bea")?.score, 6);
    assert.equal(room.state.bettingPot, 6);

    room.state.phase = "playing";
    await room.onLeave(bea as unknown as Client, CloseCode.CONSENTED);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.bettingPot, 0);
    assert.equal(room.state.players.get("ada")?.score, 12);
    assert.equal(room.state.players.get("ada")?.betWager, 0);
    assert.equal(room.state.isBettingRound, true);

    const cal = addPlayer(room, "cal", { score: 9 });
    spin(room, [ada, cal]);
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.players.get("ada")?.score, 9);
    assert.equal(room.state.players.get("ada")?.betWager, 3);
    assert.equal(room.state.players.get("cal")?.betWager, 3);
    assert.equal(room.state.bettingPot, 6);
  });

  it("keeps the host's stake when grace promotes the earliest player, then pays the pot once", async () => {
    const { room } = bootRoom();
    const ada = joinNamed(room, "ada", "Ada");
    joinNamed(room, "bea", "Bea");
    joinNamed(room, "cal", "Cal");
    for (const id of ["ada", "bea", "cal"]) room.state.players.get(id)!.score = 9;
    assert.equal(room.state.players.get("ada")?.isHost, true);
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    room.state.phase = "playing";

    const pending = beginGrace(room, ada);
    assert.equal(room.state.players.get("bea")?.isHost, true);
    assert.equal(room.state.players.get("ada")?.isHost, false);
    assert.equal(room.state.players.get("ada")?.score, 6);
    assert.equal(room.state.bettingPot, 9);

    await finishGrace(room, ada, pending, true);
    assert.equal(room.state.players.get("bea")?.isHost, true);
    assert.equal(room.state.players.get("ada")?.score, 6);
    assert.equal(room.state.players.get("ada")?.betWager, 3);
    assert.equal(room.state.bettingPot, 9);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    const payout = ["ada", "bea", "cal"].reduce((sum, id) => sum + (room.state.players.get(id)?.betPayout ?? 0), 0);
    const scores = ["ada", "bea", "cal"].reduce((sum, id) => sum + (room.state.players.get(id)?.score ?? 0), 0);
    assert.equal(payout, 9);
    assert.equal(scores, 27);
  });

  it("promotes the earliest player when the host leaves and still pays that stake", async () => {
    const { room } = bootRoom();
    const ada = joinNamed(room, "ada", "Ada");
    joinNamed(room, "bea", "Bea");
    joinNamed(room, "cal", "Cal");
    for (const id of ["ada", "bea", "cal"]) room.state.players.get(id)!.score = 9;
    room.state.roundCount = 4;
    room.startWheelPhase();
    room.state.players.get("bea")!.gameScore = 5;
    room.state.players.get("cal")!.gameScore = 1;
    room.state.phase = "playing";
    await room.onLeave(ada as unknown as Client, CloseCode.CONSENTED);

    assert.equal(room.state.players.has("ada"), false);
    assert.equal(room.state.players.get("bea")?.isHost, true);
    assert.equal(room.state.bettingPot, 9);
    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    const bea = room.state.players.get("bea")!;
    const cal = room.state.players.get("cal")!;
    assert.equal(bea.betPayout, 9);
    assert.equal(cal.betPayout, 0);
    assert.equal(bea.score + cal.score, 21);
  });

  it("moves the stake onto a name rejoin so the refund is not paid to someone else", async () => {
    const { room } = bootRoom();
    const ada = joinNamed(room, "ada", "Ada");
    joinNamed(room, "bea", "Bea");
    joinNamed(room, "cal", "Cal");
    for (const id of ["ada", "bea", "cal"]) room.state.players.get(id)!.score = 9;
    room.state.roundCount = 4;
    room.startWheelPhase();
    room.state.phase = "playing";
    const pending = beginGrace(room, ada);

    const ada2 = joinNamed(room, "ada2", "Ada");
    assert.equal(room.state.players.has("ada"), false);
    assert.equal(room.state.players.get("ada2")?.score, 6);
    assert.equal(room.state.players.get("ada2")?.betWager, 3);
    assert.equal(room.state.players.get("bea")?.isHost, true);
    await finishGrace(room, ada, pending, false);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();
    assert.equal(room.state.players.get("ada2")?.score, 9);
    assert.equal(room.state.players.get("bea")?.score, 9);
    assert.equal(room.state.players.get("cal")?.score, 9);
    assert.equal(room.state.bettingPot, 9);
    assert.equal(ada2.sessionId, "ada2");
  });

  it("swaps the selected seat when a player rejoins during betting resolution", async () => {
    const { room } = bootRoom();
    const ada = joinNamed(room, "ada", "Ada");
    joinNamed(room, "bea", "Bea");
    room.state.roundCount = 15;
    room.state.phase = "resolution";
    room.state.isBettingRound = true;
    room.state.selectedPlayers.push("ada", "bea");
    const pending = beginGrace(room, ada);
    const ada2 = joinNamed(room, "ada2", "Ada");

    assert.equal(room.state.selectedPlayers.includes("ada"), false);
    assert.equal(room.state.selectedPlayers.includes("ada2"), true);
    assert.equal(room.state.players.has("ada"), false);
    assert.equal(room.state.players.get("ada2")?.name, "Ada");
    await finishGrace(room, ada, pending, false);
  });

  it("ranks a grace seat 1st on a refund when another player has left", async () => {
    const { room, broadcasts } = bootRoom();
    const ada = addPlayer(room, "ada", { host: true, score: 9 });
    const bea = addPlayer(room, "bea", { score: 6 });
    const cal = addPlayer(room, "cal", { score: 9 });
    const dee = addPlayer(room, "dee", { score: 3 });
    room.state.roundCount = 4;
    assert.equal(room.startWheelPhase(), true);
    assert.equal(room.state.bettingPot, 12);
    room.state.phase = "playing";

    await room.onLeave(cal as unknown as Client, CloseCode.CONSENTED);
    const pending = beginGrace(room, bea);
    assert.equal(room.state.players.get("bea")?.isConnected, false);
    assert.equal(room.state.players.has("bea"), true);
    assert.equal(room.state.players.has("cal"), false);

    room.state.currentCategory = "Tapping Race";
    room.activeGame = new TappingRace();
    room.applyActiveGameResult();

    const waiting = room.state.players.get("bea")!;
    const stayer = room.state.players.get("ada")!;
    const other = room.state.players.get("dee")!;
    assert.equal(waiting.betRank, 1);
    assert.equal(stayer.betRank, 1);
    assert.equal(other.betRank, 1);
    assert.equal(waiting.score, 7);
    assert.equal(stayer.score, 10);
    assert.equal(other.score, 4);
    assert.equal(waiting.betPayout, 4);
    assert.equal(stayer.betPayout + waiting.betPayout + other.betPayout, 12);
    assert.equal(room.state.bettingRefunded, true);
    const [paid] = events<BettingPayoutPayload>(broadcasts, BETTING_PAYOUT_EVENT);
    assert.equal(paid.reason, "no-action");
    assert.equal(paid.payouts.find((entry) => entry.playerId === "bea")?.rank, 1);
    assert.equal(ada.sessionId, "ada");

    await finishGrace(room, bea, pending, false);
  });
});

function joinNamed(room: LobbyRoom, id: string, name: string): FakeClient {
  const client: FakeClient = {
    sessionId: id,
    sent: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    enqueueRaw() {},
  };
  room.clients.push(client as unknown as LobbyRoom["clients"][number]);
  room.onJoin(client as unknown as Client, { name });
  return client;
}
