import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CloseCode, type Client } from "@colyseus/core";
import { TappingRace } from "../src/games/TappingRace";
import {
  BETTING_PAYOUT_EVENT,
  BETTING_ROUND_EVENT,
  type BettingPayoutPayload,
  type BettingRoundPayload,
} from "../src/rooms/betting";
import { DEV_TOOLS_ENV, LobbyRoom } from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";

/**
 * Host dev command `dev_force_betting` queues the next round as a betting round.
 * The reply is `dev_force_betting_result` to the sender only.
 */

const RESULT = "dev_force_betting_result";

type Sent = { type: string; data: unknown };

interface Broadcast {
  type: string;
  data: unknown;
}

function client(id: string, sent: Sent[]): Client {
  return {
    sessionId: id,
    sent,
    send(type: string, data: unknown) {
      sent.push({ type, data });
    },
    enqueueRaw() {},
  } as unknown as Client;
}

function boot(): { room: LobbyRoom; broadcasts: Broadcast[] } {
  const room = new LobbyRoom();
  room.onCreate({});
  const broadcasts: Broadcast[] = [];
  room.broadcast = ((type: string, data?: unknown) => {
    broadcasts.push({ type, data });
  }) as LobbyRoom["broadcast"];
  return { room, broadcasts };
}

function seat(room: LobbyRoom, id: string, host: boolean, score: number): Sent[] {
  const sent: Sent[] = [];
  const player = new Player();
  player.id = id;
  player.name = id;
  player.isHost = host;
  player.isConnected = true;
  player.score = score;
  room.state.players.set(id, player);
  room.clients.push(client(id, sent));
  return sent;
}

function chart(
  ids: string[],
  score = 9,
): { room: LobbyRoom; sent: Record<string, Sent[]>; broadcasts: Broadcast[] } {
  const { room, broadcasts } = boot();
  const sent: Record<string, Sent[]> = {};
  ids.forEach((id, index) => {
    sent[id] = seat(room, id, index === 0, score);
  });
  room.state.phase = "chart";
  room.state.totalRounds = 15;
  return { room, sent, broadcasts };
}

function emit(room: LobbyRoom, type: string, sessionId: string, message?: unknown): void {
  const sender = room.clients.find((entry) => entry.sessionId === sessionId);
  assert.ok(sender, sessionId);
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, sender, message);
}

function results(sent: Sent[]): unknown[] {
  return sent.filter((entry) => entry.type === RESULT).map((entry) => entry.data);
}

function withDevTools(fn: () => void): void {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousFlag = process.env[DEV_TOOLS_ENV];
  process.env.NODE_ENV = "test";
  process.env[DEV_TOOLS_ENV] = "1";
  try {
    fn();
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousFlag === undefined) delete process.env[DEV_TOOLS_ENV];
    else process.env[DEV_TOOLS_ENV] = previousFlag;
  }
}

function withoutDevTools(fn: () => void): void {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousFlag = process.env[DEV_TOOLS_ENV];
  delete process.env.NODE_ENV;
  delete process.env[DEV_TOOLS_ENV];
  try {
    fn();
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousFlag === undefined) delete process.env[DEV_TOOLS_ENV];
    else process.env[DEV_TOOLS_ENV] = previousFlag;
  }
}

function finishResolution(room: LobbyRoom): void {
  assert.equal(room.state.phase, "resolution");
  for (const id of room.state.selectedPlayers.toArray()) {
    const player = room.state.players.get(id);
    if (!player?.isConnected) continue;
    while (player.pendingDiscard && player.cards.length > 2) {
      emit(room, "discard_card", id, { cardIndex: player.cards.length - 1 });
    }
    if (room.state.phase !== "resolution") return;
    emit(room, "ready", id, { isReady: true });
    if (room.state.phase !== "resolution") return;
  }
}

function settleTapping(room: LobbyRoom, scores: Record<string, number>): void {
  room.state.currentCategory = "Tapping Race";
  for (const [id, gameScore] of Object.entries(scores)) {
    const player = room.state.players.get(id);
    assert.ok(player, id);
    player.gameScore = gameScore;
  }
  room.activeGame = new TappingRace();
  room.applyActiveGameResult();
}

function bettingSnapshot(room: LobbyRoom, ids: string[]) {
  return {
    pot: room.state.bettingPot,
    refunded: room.state.bettingRefunded,
    players: Object.fromEntries(ids.map((id) => {
      const player = room.state.players.get(id);
      assert.ok(player, id);
      return [id, {
        score: player.score,
        wager: player.betWager,
        payout: player.betPayout,
        net: player.betNet,
        rank: player.betRank,
        drinks: player.drinks,
      }];
    })),
  };
}

describe("dev force betting", { concurrency: 1 }, () => {
  it("makes only the next round a betting round and leaves the every-5th schedule", () => {
    withDevTools(() => {
      const ids = ["ada", "bea", "cal"];
      const { room, sent, broadcasts } = chart(ids);
      const natural = chart(ids);

      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), [{ status: "queued" }]);
      assert.deepEqual(results(sent.bea), []);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.roundCount, 0);

      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.roundCount, 0, "the wheel does not advance roundCount");
      assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ids);
      const [opened] = broadcasts
        .filter((entry) => entry.type === BETTING_ROUND_EVENT)
        .map((entry) => entry.data as BettingRoundPayload);
      assert.equal(opened.roundCount, 1);
      assert.equal(opened.mode, "BR");
      assert.equal(opened.pot, 9);

      natural.room.state.phase = "chart";
      natural.room.state.roundCount = 4;
      assert.equal(natural.room.startWheelPhase(), true);
      assert.equal(natural.room.state.currentGameType, "BR");

      const taps = { ada: 30, bea: 20, cal: 10 };
      settleTapping(room, taps);
      settleTapping(natural.room, taps);
      assert.deepEqual(bettingSnapshot(room, ids), bettingSnapshot(natural.room, ids));
      assert.equal(room.state.players.get("ada")?.score, 12);
      assert.equal(room.state.players.get("bea")?.score, 8);
      assert.equal(room.state.players.get("cal")?.score, 7);
      assert.equal(room.state.players.get("ada")?.drinks, 0);
      assert.equal(room.state.players.get("bea")?.drinks, 1);
      assert.equal(room.state.players.get("cal")?.drinks, 1);
      const [paid] = broadcasts
        .filter((entry) => entry.type === BETTING_PAYOUT_EVENT)
        .map((entry) => entry.data as BettingPayoutPayload);
      assert.equal(paid.reason, "payout");
      assert.equal(paid.refunded, false);
      assert.equal(paid.pot, 9);
      assert.equal(paid.payouts.reduce((sum, entry) => sum + entry.payout, 0), 9);

      room.startResolutionPhase();
      assert.equal(room.state.roundCount, 1);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.players.get("ada")?.score, 12, "resolution does not add the normal +3");
      finishResolution(room);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.isBettingRound, false, "round 2 is not a betting round");

      const naturalBetting = new Set([5, 10]);
      while (room.state.roundCount < 11) {
        const upcoming: number = room.state.roundCount + 1;
        const betting = naturalBetting.has(upcoming);
        assert.equal(room.state.phase, "chart");
        assert.equal(room.state.isBettingRound, betting, `chart before round ${upcoming}`);
        assert.equal(room.startWheelPhase(), true);
        assert.equal(room.state.isBettingRound, betting, `wheel for round ${upcoming}`);
        assert.equal(room.state.bettingPot, betting ? 9 : 0, `pot for round ${upcoming}`);
        if (betting) {
          assert.equal(room.state.currentGameType, "BR");
          assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ids);
        }
        room.startResolutionPhase();
        finishResolution(room);
      }
      assert.equal(room.state.roundCount, 11);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.isBettingRound, false);
    });
  });

  it("sends FORCE START and the wheel to Battle Royale", () => {
    withDevTools(() => {
      const forced = chart(["ada", "bea", "cal"]);
      emit(forced.room, "dev_force_betting", "ada");
      emit(forced.room, "dev_start_wheel", "ada", {
        type: "1v1",
        category: "Trivia",
        selectedPlayers: ["ada", "bea"],
      });
      assert.equal(forced.room.state.phase, "wheel");
      assert.equal(forced.room.state.currentGameType, "BR");
      assert.equal(forced.room.state.currentCategory, "Trivia");
      assert.deepEqual(forced.room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
      assert.equal(forced.room.state.bettingPot, 9);
      assert.equal(forced.room.state.players.get("ada")?.betWager, 3);
      assert.equal(forced.room.state.players.get("bea")?.betWager, 3);
      assert.equal(forced.room.state.players.get("cal")?.betWager, 3);
      assert.equal(forced.room.state.players.get("ada")?.score, 6);

      const wheel = chart(["ada", "bea", "cal"]);
      emit(wheel.room, "dev_force_betting", "ada");
      assert.equal(wheel.room.forceWheelPhase("1v1", "Scrabble", ["ada", "bea"]), true);
      assert.equal(wheel.room.state.currentGameType, "BR");
      assert.equal(wheel.room.state.currentCategory, "Scrabble");
      assert.deepEqual(wheel.room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
      assert.equal(wheel.room.state.bettingPot, 9);
    });
  });

  it("is a no-op when the next round is already betting", () => {
    withDevTools(() => {
      const natural = chart(["ada", "bea", "cal"]);
      for (let played = 0; played < 4; played += 1) {
        assert.equal(natural.room.startWheelPhase(), true);
        assert.equal(natural.room.state.bettingPot, 0);
        natural.room.startResolutionPhase();
        finishResolution(natural.room);
      }
      assert.equal(natural.room.state.roundCount, 4);
      assert.equal(natural.room.state.phase, "chart");
      assert.equal(natural.room.state.isBettingRound, true);
      const before = natural.room.state.players.get("ada")?.score;

      emit(natural.room, "dev_force_betting", "ada");
      assert.deepEqual(results(natural.sent.ada), [{ status: "already_betting" }]);
      assert.deepEqual(results(natural.sent.bea), []);
      assert.equal(natural.room.state.isBettingRound, true);
      assert.equal(natural.room.state.bettingPot, 0);
      assert.equal(natural.room.state.players.get("ada")?.score, before);

      assert.equal(natural.room.startWheelPhase(), true);
      assert.equal(natural.room.state.currentGameType, "BR");
      assert.equal(natural.room.state.bettingPot, 9);
      natural.room.startResolutionPhase();
      finishResolution(natural.room);
      assert.equal(natural.room.state.roundCount, 5);
      assert.equal(natural.room.state.phase, "chart");
      assert.equal(natural.room.state.isBettingRound, false, "round 6 stays off the betting schedule");

      const twice = chart(["ada", "bea"]);
      emit(twice.room, "dev_force_betting", "ada");
      emit(twice.room, "dev_force_betting", "ada");
      assert.deepEqual(results(twice.sent.ada), [
        { status: "queued" },
        { status: "already_betting" },
      ]);
      assert.equal(twice.room.startWheelPhase(), true);
      assert.equal(twice.room.state.currentGameType, "BR");
      assert.equal(twice.room.state.bettingPot, 6);
      twice.room.startResolutionPhase();
      finishResolution(twice.room);
      assert.equal(twice.room.state.roundCount, 1);
      assert.equal(twice.room.state.isBettingRound, false);
      assert.equal(twice.room.startWheelPhase(), true);
      assert.equal(twice.room.state.bettingPot, 0, "the second request did not queue round 2");
    });
  });

  it("drops the command when dev tools are off or the sender is not the host", () => {
    withoutDevTools(() => {
      const { room, sent } = chart(["ada", "bea", "cal"]);
      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), []);
      assert.deepEqual(results(sent.bea), []);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(room.state.bettingPot, 0);
      assert.equal(room.state.players.get("ada")?.score, 9);

      room.state.phase = "chart";
      room.state.roundCount = 0;
      room.state.isBettingRound = false;
      room.state.bettingPot = 0;
      process.env.NODE_ENV = "production";
      process.env[DEV_TOOLS_ENV] = "1";
      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), []);
      assert.equal(room.state.isBettingRound, false);

      process.env.NODE_ENV = "development";
      delete process.env[DEV_TOOLS_ENV];
      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), []);
      assert.equal(room.state.isBettingRound, false);
    });

    withDevTools(() => {
      const { room, sent } = chart(["ada", "bea", "cal"]);
      emit(room, "dev_force_betting", "bea");
      assert.deepEqual(results(sent.bea), []);
      assert.deepEqual(results(sent.ada), []);
      assert.equal(room.state.isBettingRound, false);
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.bettingPot, 0);
      assert.equal(room.state.isBettingRound, false);

      room.state.phase = "chart";
      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), [{ status: "queued" }]);
      assert.equal(room.state.isBettingRound, true);
    });
  });

  it("keeps a queued round through an abort so the replay stakes again", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousFlag = process.env[DEV_TOOLS_ENV];
    process.env.NODE_ENV = "test";
    process.env[DEV_TOOLS_ENV] = "1";
    try {
      const { room } = chart(["ada", "bea"]);
      emit(room, "dev_force_betting", "ada");
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.bettingPot, 6);
      assert.equal(room.state.players.get("ada")?.score, 6);

      room.state.phase = "playing";
      const bea = room.clients.find((entry) => entry.sessionId === "bea");
      assert.ok(bea);
      await room.onLeave(bea, CloseCode.CONSENTED);

      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.isBettingRound, true);
      assert.equal(room.state.bettingPot, 0);
      assert.equal(room.state.players.get("ada")?.score, 9);
      assert.equal(room.state.players.has("bea"), false);

      seat(room, "cal", false, 9);
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.bettingPot, 6);
      assert.equal(room.state.players.get("ada")?.betWager, 3);
      assert.equal(room.state.players.get("cal")?.betWager, 3);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousFlag === undefined) delete process.env[DEV_TOOLS_ENV];
      else process.env[DEV_TOOLS_ENV] = previousFlag;
    }
  });

  it("queues the round after the one already on the wheel", () => {
    withDevTools(() => {
      const { room, sent } = chart(["ada", "bea", "cal"]);
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.phase, "wheel");
      assert.equal(room.state.roundCount, 0);
      assert.equal(room.state.bettingPot, 0);

      emit(room, "dev_force_betting", "ada");
      assert.deepEqual(results(sent.ada), [{ status: "queued" }]);
      assert.equal(room.state.isBettingRound, false, "the round already spinning stays a normal round");
      assert.equal(room.state.bettingPot, 0);

      room.startResolutionPhase();
      finishResolution(room);
      assert.equal(room.state.roundCount, 1);
      assert.equal(room.state.phase, "chart");
      assert.equal(room.state.isBettingRound, true, "round 2 is the queued betting round");
      assert.equal(room.startWheelPhase(), true);
      assert.equal(room.state.currentGameType, "BR");
      assert.equal(room.state.bettingPot, 9);
    });
  });
});
