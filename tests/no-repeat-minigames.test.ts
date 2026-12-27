import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { CATEGORIES, LobbyRoom } from "../src/rooms/LobbyRoom";
import { RETURN_TO_LOBBY_MESSAGE } from "../src/rooms/matchLength";
import { Player } from "../src/rooms/schema/LobbyState";
import { enableDevTools } from "./helpers";

enableDevTools();

type Sent = { type: string; data: unknown };

interface MatchMemory {
  playedCategories: Set<string>;
  lastPlayedCategory: string | null;
  matchOver: boolean;
  beginMatchFromLobby(): void;
}

function client(id: string, sent: Sent[] = []): Client {
  return {
    sessionId: id,
    send(type: string, data: unknown) {
      sent.push({ type, data });
    },
    enqueueRaw() {},
  } as unknown as Client;
}

function boot(): LobbyRoom {
  const room = new LobbyRoom();
  room.onCreate({});
  room.broadcast = (() => {}) as LobbyRoom["broadcast"];
  return room;
}

function seat(room: LobbyRoom, ids: string[]): void {
  ids.forEach((id, index) => {
    const player = new Player();
    player.id = id;
    player.name = id;
    player.isHost = index === 0;
    player.isConnected = true;
    room.state.players.set(id, player);
    room.clients.push(client(id));
  });
  room.state.phase = "chart";
}

function memory(room: LobbyRoom): MatchMemory {
  return room as unknown as MatchMemory;
}

function emit(room: LobbyRoom, type: string, sessionId: string, message?: unknown): void {
  const sender = room.clients.find((entry) => entry.sessionId === sessionId);
  assert.ok(sender, sessionId);
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, sender, message);
}

function withRandom(values: number[], fn: () => void): void {
  const real = Math.random;
  let index = 0;
  Math.random = () => {
    const value = values[Math.min(index, values.length - 1)] ?? 0;
    index += 1;
    return value;
  };
  try {
    fn();
  } finally {
    Math.random = real;
  }
}

function withoutAnimationTimers(fn: () => void): void {
  const real = global.setTimeout;
  global.setTimeout = ((callback: TimerHandler) => {
    if (typeof callback === "function") callback();
    return { unref() {}, ref() {}, hasRef() { return false; } };
  }) as unknown as typeof setTimeout;
  try {
    fn();
  } finally {
    global.setTimeout = real;
  }
}

function stopClock(room: LobbyRoom): void {
  if (room.gameLoopInterval) {
    clearInterval(room.gameLoopInterval);
    room.gameLoopInterval = null;
  }
}

function chartRoom(): LobbyRoom {
  const room = boot();
  seat(room, ["ada", "bea", "cal"]);
  return room;
}

/** Spin, then start the round so the landed category is marked played. */
function playSpunRound(room: LobbyRoom, randomValue = 0): string {
  withRandom([randomValue], () => {
    assert.equal(room.startWheelPhase(), true);
  });
  const category = room.state.currentCategory;
  room.startCountdownPhase();
  stopClock(room);
  return category;
}

function returnToChart(room: LobbyRoom): void {
  stopClock(room);
  room.activeGame = null;
  room.state.phase = "chart";
  room.state.wheelLanded = false;
  room.state.roundCount += 1;
}

function playMatchRounds(room: LobbyRoom, rounds: number): string[] {
  const played: string[] = [];
  for (let round = 0; round < rounds; round++) {
    played.push(playSpunRound(room, 0));
    if (round < rounds - 1) returnToChart(room);
  }
  return played;
}

describe("no-repeat mini-games", { concurrency: 1 }, () => {
  it("plays 10 unique mini-games in a 10-round match", () => {
    const room = chartRoom();
    try {
      const played = playMatchRounds(room, 10);
      assert.equal(played.length, 10);
      assert.equal(new Set(played).size, 10);
      assert.deepEqual([...memory(room).playedCategories].sort(), [...played].sort());
    } finally {
      stopClock(room);
    }
  });

  it("plays 12 unique mini-games in a 12-round match", () => {
    const room = chartRoom();
    try {
      const played = playMatchRounds(room, 12);
      assert.equal(played.length, 12);
      assert.equal(new Set(played).size, 12);
      assert.deepEqual([...played].sort(), [...CATEGORIES].sort());
    } finally {
      stopClock(room);
    }
  });

  it("refills after 12 games without repeating round 12 on round 13", () => {
    const room = chartRoom();
    try {
      const firstCycle = playMatchRounds(room, 12);
      assert.equal(new Set(firstCycle).size, 12);
      const round12 = firstCycle[11];
      assert.equal(memory(room).lastPlayedCategory, round12);

      returnToChart(room);
      // A roll that would have landed on the last CATEGORIES slot must still
      // skip the round-12 game after the pool refills.
      const round13 = playSpunRound(room, 0.999);
      assert.notEqual(round13, round12);
      assert.equal(CATEGORIES.includes(round13), true);
      assert.equal(memory(room).playedCategories.has(round13), true);
      assert.equal(memory(room).playedCategories.has(round12), false);
      assert.equal(memory(room).lastPlayedCategory, round13);

      returnToChart(room);
      const round14 = playSpunRound(room, 0);
      const round15 = (() => {
        returnToChart(room);
        return playSpunRound(room, 0);
      })();
      assert.equal(new Set([round13, round14, round15]).size, 3);
      assert.notEqual(round14, round13);
    } finally {
      stopClock(room);
    }
  });

  it("Respin excludes the just-spun game when another unplayed option exists and does not mark it played", () => {
    const room = chartRoom();
    try {
      withRandom([0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      const spun = room.state.currentCategory;
      assert.equal(spun, CATEGORIES[0]);
      assert.equal(memory(room).playedCategories.has(spun), false);
      assert.equal(room.state.phase, "wheel");

      // Same roll would pick the just-spun game again if Respin did not exclude it.
      withRandom([0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      const respun = room.state.currentCategory;
      assert.notEqual(respun, spun);
      assert.equal(memory(room).playedCategories.has(spun), false);
      assert.equal(memory(room).playedCategories.has(respun), false);

      room.startCountdownPhase();
      stopClock(room);
      assert.equal(memory(room).playedCategories.has(respun), true);
      assert.equal(memory(room).playedCategories.has(spun), false);
      assert.equal(memory(room).lastPlayedCategory, respun);
    } finally {
      stopClock(room);
    }
  });

  it("Respin after a refill still cannot land on round 12 or the skipped round-13 spin", () => {
    const room = chartRoom();
    try {
      const firstCycle = playMatchRounds(room, 12);
      const round12 = firstCycle[11];
      returnToChart(room);

      withRandom([0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      const spun = room.state.currentCategory;
      assert.notEqual(spun, round12);

      withRandom([0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      const respun = room.state.currentCategory;
      assert.notEqual(respun, spun);
      assert.notEqual(respun, round12);
      assert.equal(memory(room).playedCategories.has(spun), false);

      room.startCountdownPhase();
      stopClock(room);
      assert.equal(memory(room).playedCategories.has(respun), true);
      assert.equal(memory(room).playedCategories.has(spun), false);
    } finally {
      stopClock(room);
    }
  });

  it("marks a Wild Card game played and leaves the skipped spun game unplayed", () => {
    const room = chartRoom();
    try {
      withRandom([0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      const spun = room.state.currentCategory;
      const wild = CATEGORIES.find((category) => category !== spun);
      assert.ok(wild);

      room.state.players.get("ada")?.cards.push("WILD CARD");
      withoutAnimationTimers(() => {
        emit(room, "use_card", "ada", {
          cardId: "WILD CARD",
          category: wild,
          type: "BR",
        });
      });
      assert.equal(room.state.currentCategory, wild);
      assert.equal(memory(room).playedCategories.has(spun), false);
      assert.equal(memory(room).playedCategories.has(wild), false);

      room.startCountdownPhase();
      stopClock(room);
      assert.equal(memory(room).playedCategories.has(wild), true);
      assert.equal(memory(room).playedCategories.has(spun), false);
      assert.equal(memory(room).lastPlayedCategory, wild);
    } finally {
      stopClock(room);
    }
  });

  it("marks a DEV menu game played when that round starts", () => {
    const room = chartRoom();
    try {
      emit(room, "dev_start_wheel", "ada", {
        type: "BR",
        category: "Stake Your Claim",
      });
      assert.equal(room.state.currentCategory, "Stake Your Claim");
      assert.equal(memory(room).playedCategories.has("Stake Your Claim"), false);
      room.startCountdownPhase();
      stopClock(room);
      assert.equal(memory(room).playedCategories.has("Stake Your Claim"), true);
      assert.equal(memory(room).lastPlayedCategory, "Stake Your Claim");
    } finally {
      stopClock(room);
    }
  });

  it("resets playedCategories and lastPlayedCategory on rematch and on a new match start", () => {
    const room = chartRoom();
    try {
      playMatchRounds(room, 3);
      assert.equal(memory(room).playedCategories.size, 3);
      assert.ok(memory(room).lastPlayedCategory);

      room.state.phase = "resolution";
      room.state.roundCount = room.state.totalRounds;
      room.state.selectedPlayers.clear();
      room.state.selectedPlayers.push("ada", "bea", "cal");
      emit(room, "ready", "ada", { isReady: true });
      emit(room, "ready", "bea", { isReady: true });
      emit(room, "ready", "cal", { isReady: true });
      assert.equal(room.state.phase, "gameover");

      emit(room, RETURN_TO_LOBBY_MESSAGE, "ada");
      assert.equal(room.state.phase, "lobby");
      assert.equal(memory(room).playedCategories.size, 0);
      assert.equal(memory(room).lastPlayedCategory, null);

      memory(room).beginMatchFromLobby();
      assert.equal(room.state.phase, "chart");
      assert.equal(memory(room).playedCategories.size, 0);
      assert.equal(memory(room).lastPlayedCategory, null);

      const replay = playSpunRound(room, 0);
      assert.equal(CATEGORIES.includes(replay), true);
      assert.equal(memory(room).playedCategories.size, 1);
    } finally {
      stopClock(room);
    }
  });

  it("keeps Hot Potato on Battle Royale after the no-repeat pool is in use", () => {
    const room = boot();
    seat(room, ["ada", "bea", "cal", "dee"]);
    try {
      const hotPotatoIndex = CATEGORIES.indexOf("Hot Potato");
      assert.ok(hotPotatoIndex >= 0);
      const categoryRoll = (hotPotatoIndex + 0.1) / CATEGORIES.length;
      withRandom([0.1, categoryRoll], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      assert.equal(room.state.currentCategory, "Hot Potato");
      assert.equal(room.state.currentGameType, "BR");
    } finally {
      stopClock(room);
    }
  });
});
