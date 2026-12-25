import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import {
  CATEGORIES,
  GAME_TYPES,
  LobbyRoom,
  NON_2V2_CATEGORIES,
} from "../src/rooms/LobbyRoom";
import { Player } from "../src/rooms/schema/LobbyState";
import { enableDevTools } from "./helpers";

enableDevTools();

type Sent = { type: string; data: unknown };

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
    player.score = 9;
    room.state.players.set(id, player);
    room.clients.push(client(id));
  });
  room.state.phase = "chart";
}

function idsFor(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `p${index + 1}`);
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

function emit(room: LobbyRoom, type: string, sessionId: string, message?: unknown): void {
  const sender = room.clients.find((entry) => entry.sessionId === sessionId);
  assert.ok(sender, sessionId);
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, sender, message);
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

describe("game modes", { concurrency: 1 }, () => {
  it("lists only 2v2 and BR, and keeps 12 mini-games with Rock Paper Scissors gone", () => {
    assert.deepEqual([...GAME_TYPES], ["2v2", "BR"]);
    assert.equal(CATEGORIES.length, 12);
    assert.equal(CATEGORIES.includes("Rock Paper Scissors"), false);
    assert.equal(existsSync(join("src/games/RockPaperScissors.ts")), false);

    const games = readdirSync("src/games").filter((name) => (
      name.endsWith(".ts") && name !== "IMiniGame.ts" && name !== "team2v2.ts"
    ));
    assert.equal(games.length, 12);

    const roots = ["src", "README.md"];
    const hits: string[] = [];
    const walk = (path: string) => {
      if (path.endsWith(".md") || path.endsWith(".ts")) {
        const text = readFileSync(path, "utf8");
        if (text.includes("Rock Paper Scissors") || text.includes("RockPaperScissors")) hits.push(path);
        return;
      }
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        walk(join(path, entry.name));
      }
    };
    for (const root of roots) walk(root);
    assert.deepEqual(hits, []);
  });

  it("draws 2v2 only when exactly 4 players are connected", () => {
    for (const count of [2, 3, 4, 5, 6, 8, 12]) {
      const room = boot();
      seat(room, idsFor(count));
      withRandom(count === 4 ? [0.1, 0] : [0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      if (count === 4) {
        assert.equal(room.state.currentGameType, "2v2");
      } else {
        assert.equal(room.state.currentGameType, "BR");
      }
      assert.equal(room.state.selectedPlayers.length, count);
    }
  });

  it("always uses BR for 2, 3, and 5+ connected players even when the type roll would have been 2v2", () => {
    for (const count of [2, 3, 5, 7, 12]) {
      const room = boot();
      seat(room, idsFor(count));
      withRandom([0.1, 0], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      assert.equal(room.state.currentGameType, "BR", `${count} players`);
      assert.equal(room.state.selectedPlayers.length, count);
    }
  });

  it("falls back to BR when 2v2 is drawn for a non-2v2 game", () => {
    for (const category of NON_2V2_CATEGORIES) {
      const room = boot();
      seat(room, ["ada", "bea", "cal", "dee"]);
      const categoryIndex = CATEGORIES.indexOf(category);
      assert.ok(categoryIndex >= 0, category);
      const categoryRoll = (categoryIndex + 0.1) / CATEGORIES.length;
      withRandom([0.1, categoryRoll], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      assert.equal(room.state.currentCategory, category);
      assert.equal(room.state.currentGameType, "BR", category);
      assert.equal(room.state.selectedPlayers.length, 4);
    }
  });

  it("keeps 2v2 for a team game when exactly 4 players are connected", () => {
    for (const category of ["Tapping Race", "Simon Says", "Screen Painting", "Perfection"]) {
      const room = boot();
      seat(room, ["ada", "bea", "cal", "dee"]);
      const categoryIndex = CATEGORIES.indexOf(category);
      const categoryRoll = (categoryIndex + 0.1) / CATEGORIES.length;
      withRandom([0.1, categoryRoll], () => {
        assert.equal(room.startWheelPhase(), true);
      });
      assert.equal(room.state.currentCategory, category);
      assert.equal(room.state.currentGameType, "2v2", category);
      assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal", "dee"]);
    }
  });

  it("shuffles 2v2 contestants so teams are not locked to join order", () => {
    const seen = new Set<string>();
    const categoryIndex = CATEGORIES.indexOf("Lumber Cut");
    const categoryRoll = (categoryIndex + 0.1) / CATEGORIES.length;
    for (let attempt = 0; attempt < 40; attempt++) {
      const room = boot();
      seat(room, ["ada", "bea", "cal", "dee"]);
      const real = Math.random;
      let calls = 0;
      Math.random = () => {
        calls += 1;
        if (calls === 1) return 0.1;
        if (calls === 2) return categoryRoll;
        return real();
      };
      try {
        assert.equal(room.startWheelPhase(), true);
      } finally {
        Math.random = real;
      }
      assert.equal(room.state.currentGameType, "2v2");
      seen.add(room.state.selectedPlayers.toArray().join(","));
    }
    assert.ok(seen.size > 1, "2v2 shuffle never changed contestant order");
  });

  it("keeps betting rounds on BR even with 4 players", () => {
    const room = boot();
    seat(room, ["ada", "bea", "cal", "dee"]);
    room.state.roundCount = 4;
    withRandom([0.1, 0], () => {
      assert.equal(room.startWheelPhase(), true);
    });
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.selectedPlayers.length, 4);
  });

  it("coerces incoming 1v1 payloads from forceWheelPhase, the dev menu, and Wild Card to BR", () => {
    const forced = boot();
    seat(forced, ["ada", "bea", "cal"]);
    assert.equal(forced.forceWheelPhase("1v1", "Trivia", ["ada", "bea"]), true);
    assert.equal(forced.state.currentGameType, "BR");
    assert.deepEqual(forced.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);

    const dev = boot();
    seat(dev, ["ada", "bea", "cal"]);
    emit(dev, "dev_start_wheel", "ada", {
      type: "1v1",
      category: "Trivia",
      selectedPlayers: ["ada", "bea"],
    });
    assert.equal(dev.state.currentGameType, "BR");
    assert.deepEqual(dev.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);

    const wild = boot();
    seat(wild, ["ada", "bea", "cal"]);
    wild.state.players.get("ada")?.cards.push("WILD CARD");
    withoutAnimationTimers(() => {
      emit(wild, "use_card", "ada", {
        cardId: "WILD CARD",
        category: "Scrabble",
        type: "1v1",
        selectedPlayers: ["ada", "bea"],
      });
    });
    assert.equal(wild.state.currentGameType, "BR");
    assert.equal(wild.state.currentCategory, "Scrabble");
    assert.deepEqual(wild.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal"]);
  });

  it("coerces 2v2 to BR unless exactly 4 players are connected and the game supports teams", () => {
    const three = boot();
    seat(three, ["ada", "bea", "cal"]);
    assert.equal(three.forceWheelPhase("2v2", "Tapping Race", ["ada", "bea", "cal"]), true);
    assert.equal(three.state.currentGameType, "BR");
    assert.equal(three.state.selectedPlayers.length, 3);

    const five = boot();
    seat(five, idsFor(5));
    assert.equal(five.forceWheelPhase("2v2", "Tapping Race", idsFor(5)), true);
    assert.equal(five.state.currentGameType, "BR");
    assert.equal(five.state.selectedPlayers.length, 5);

    for (const category of NON_2V2_CATEGORIES) {
      const room = boot();
      seat(room, ["ada", "bea", "cal", "dee"]);
      assert.equal(room.forceWheelPhase("2v2", category, ["ada", "bea", "cal", "dee"]), true);
      assert.equal(room.state.currentGameType, "BR", category);
      assert.equal(room.state.selectedPlayers.length, 4);
    }
  });

  it("lets Wild Card ignore a partial selectedPlayers roster and include every connected player", () => {
    const room = boot();
    seat(room, ["ada", "bea", "cal", "dee"]);
    room.state.players.get("ada")?.cards.push("WILD CARD");
    withoutAnimationTimers(() => {
      emit(room, "use_card", "ada", {
        cardId: "WILD CARD",
        category: "Trivia",
        type: "BR",
        selectedPlayers: ["ada", "bea"],
      });
    });
    assert.equal(room.state.currentCategory, "Trivia");
    assert.deepEqual(room.state.selectedPlayers.toArray().slice().sort(), ["ada", "bea", "cal", "dee"]);
  });
});
