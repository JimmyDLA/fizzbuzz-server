import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CloseCode, ServerError, type Client } from "@colyseus/core";
import { BalloonInflate } from "../src/games/BalloonInflate";
import { Cyclone } from "../src/games/Cyclone";
import { HotPotato } from "../src/games/HotPotato";
import { LumberCut } from "../src/games/LumberCut";
import { MathProblem } from "../src/games/MathProblem";
import { Perfection } from "../src/games/Perfection";
import { ScreenPainting } from "../src/games/ScreenPainting";
import { SimonSays, publicSimonSaysState } from "../src/games/SimonSays";
import { TappingRace } from "../src/games/TappingRace";
import { Trivia } from "../src/games/Trivia";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import { OnlineRoom, setOnlineJoinAuthForTests } from "../src/rooms/OnlineRoom";
import { readClientIp } from "../src/security/clientIp";
import {
  JOIN_RATE_LIMITED_CODE,
  readSecurityConfig,
  runWithSecurityConfig,
} from "../src/security/securityConfig";
import { ConnectionMessageRateLimiter } from "../src/security/messageRateLimit";
import {
  joinThrottleSnapshot,
  resetJoinThrottleForTests,
  setJoinThrottleNowForTests,
} from "../src/security/joinThrottle";
import { SlidingWindowCounter } from "../src/security/slidingWindow";
import { TokenBucketLimiter } from "../src/security/tokenBucket";
import { client, makeState, player, withClock } from "./helpers";

function pair(category: string) {
  return makeState({
    type: "1v1",
    category,
    players: [
      { id: "a", name: "Ada" },
      { id: "b", name: "Bea" },
    ],
  });
}

function gameData(state: ReturnType<typeof makeState>, id = "a"): any {
  return JSON.parse(player(state, id).gameData || "{}");
}

describe("security config", () => {
  it("uses generous production defaults and keeps join throttling off outside production", () => {
    const defaults = readSecurityConfig({});
    assert.equal(defaults.maxTapsPerSecond, 25);
    assert.equal(defaults.messageRateCapacity, 60);
    assert.equal(defaults.messageRateRefillPerSec, 40);
    assert.equal(defaults.joinThrottleEnabled, false);
    assert.equal(readSecurityConfig({ NODE_ENV: "production" }).joinThrottleEnabled, true);
    assert.equal(readSecurityConfig({ JOIN_THROTTLE: "1" }).joinThrottleEnabled, true);
    assert.equal(readSecurityConfig({ NODE_ENV: "production", JOIN_THROTTLE: "0" }).joinThrottleEnabled, false);
  });
});

describe("Screen Painting hardening", () => {
  it("rejects NaN, negative, infinite, and out-of-range coverage", () => {
    const state = pair("Screen Painting");
    const game = new ScreenPainting();
    game.onInit(state);
    for (const coverage of [Number.NaN, Number.POSITIVE_INFINITY, -1, 101, "50", null]) {
      game.onMessage(client("a"), { action: "progress", coverage }, state);
    }
    assert.equal(player(state, "a").gameScore, 0);
  });

  it("rejects an impossible coverage jump and an instant finish", () => {
    const state = pair("Screen Painting");
    const game = new ScreenPainting();
    withClock((advance) => {
      game.onInit(state);
      game.onMessage(client("a"), { action: "progress", coverage: 100 }, state);
      assert.equal(player(state, "a").gameScore, 0);
      game.onMessage(client("a"), { action: "finished" }, state);
      assert.equal(player(state, "a").gameScore, 0);
      assert.equal(gameData(state).finished, false);

      advance(200);
      game.onMessage(client("a"), { action: "progress", coverage: 30 }, state);
      assert.equal(player(state, "a").gameScore, 30);
      game.onMessage(client("a"), { action: "finished" }, state);
      assert.notEqual(player(state, "a").gameScore, 100);
    });
  });

  it("accepts gradual progress and a finish after plausible elapsed time", () => {
    const state = pair("Screen Painting");
    const game = new ScreenPainting();
    withClock((advance) => {
      game.onInit(state);
      for (const coverage of [25, 50, 75, 100]) {
        advance(300);
        game.onMessage(client("a"), { action: "progress", coverage }, state);
      }
      assert.equal(player(state, "a").gameScore, 100);
      advance(100);
      game.onMessage(client("a"), { action: "finished" }, state);
      assert.equal(player(state, "a").gameScore, 100);
      assert.equal(gameData(state).finished, true);
      assert.equal(gameData(state).winnerId, "a");
    });
  });
});

describe("Cyclone hardening", () => {
  it("accepts a light index in range and rejects NaN, floats, and out-of-bounds stops", () => {
    const state = pair("Cyclone");
    const game = new Cyclone();
    game.onInit(state);

    game.onMessage(client("a"), { action: "stop", index: 0 }, state);
    assert.equal(JSON.parse(player(state, "a").gameData).stoppedIndex, 0);

    for (const index of [Number.NaN, Number.POSITIVE_INFINITY, -1, 50, 1.5, "3", null]) {
      game.onMessage(client("b"), { action: "stop", index }, state);
    }
    game.onMessage(client("b"), { action: "stop", index: 4, timestamp: -10 }, state);
    assert.equal(JSON.parse(player(state, "b").gameData).stoppedIndex, null);

    game.onMessage(client("b"), { action: "stop", index: 4 }, state);
    assert.equal(JSON.parse(player(state, "b").gameData).stoppedIndex, 4);
  });
});

describe("Perfection hardening", () => {
  it("rejects impossible place floods and invalid shape ids", () => {
    const state = pair("Perfection");
    const game = new Perfection();
    game.onInit(state);

    withClock(() => {
      game.onMessage(client("a"), { action: "place", shapeId: Number.NaN }, state);
      game.onMessage(client("a"), { action: "place", shapeId: 99 }, state);
      game.onMessage(client("a"), { action: "place", score: 16 }, state);
      assert.equal(player(state, "a").gameScore, 1);

      for (let i = 0; i < 20; i++) {
        game.onMessage(client("a"), { action: "place" }, state);
      }
      assert.ok(player(state, "a").gameScore <= 10);
      assert.ok(player(state, "a").gameScore < 16);
    });
  });

  it("lets a fast but plausible placement finish the board", () => {
    const state = pair("Perfection");
    const game = new Perfection();
    game.onInit(state);
    withClock((advance) => {
      for (let i = 0; i < 16; i++) {
        game.onMessage(client("a"), { action: "place", shapeId: i }, state);
        advance(120);
      }
    });
    assert.equal(player(state, "a").gameScore, 16);
    assert.equal(gameData(state).finished, true);
  });
});

describe("Balloon Inflate hardening", () => {
  it("ignores client-supplied size and rejects NaN pressure or a pump flood", () => {
    const state = pair("Balloon Inflate");
    const game = new BalloonInflate();
    game.onInit(state);

    withClock(() => {
      game.onMessage(client("a"), { action: "pump", size: 100 }, state);
      assert.equal(JSON.parse(player(state, "a").gameData).size, 4);

      game.onMessage(client("a"), { action: "pump", pressure: Number.NaN }, state);
      game.onMessage(client("a"), { action: "pump", size: Number.POSITIVE_INFINITY }, state);
      game.onMessage(client("a"), { action: "pump", timestamp: -1 }, state);
      assert.equal(JSON.parse(player(state, "a").gameData).size, 4);

      for (let i = 0; i < 30; i++) {
        game.onMessage(client("a"), { action: "pump" }, state);
      }
      const size = JSON.parse(player(state, "a").gameData).size;
      assert.ok(size < 100, `flood should not pop instantly, size=${size}`);
    });
  });

  it("still lets a steady pump reach 100", () => {
    const state = pair("Balloon Inflate");
    const game = new BalloonInflate();
    game.onInit(state);
    withClock((advance) => {
      for (let i = 0; i < 25; i++) {
        game.onMessage(client("a"), { action: "pump" }, state);
        advance(80);
      }
    });
    assert.equal(JSON.parse(player(state, "a").gameData).size, 100);
  });
});

describe("tap-rate caps", () => {
  it("counts fast human tapping and drops a scripted flood", () => {
    const state = pair("Tapping Race");
    const game = new TappingRace();
    game.onInit(state);

    withClock((advance) => {
      for (let i = 0; i < 20; i++) {
        game.onMessage(client("a"), { action: "tap" }, state);
        advance(50);
      }
    });
    assert.equal(player(state, "a").gameScore, 20);

    game.onInit(state);
    withClock(() => {
      for (let i = 0; i < 80; i++) {
        game.onMessage(client("a"), { action: "tap" }, state);
      }
    });
    assert.equal(player(state, "a").gameScore, 25);
  });

  it("applies the same cap to Lumber Cut pulls and Hot Potato passes", () => {
    const lumberState = pair("Lumber Cut");
    const lumber = new LumberCut();
    lumber.onInit(lumberState);
    withClock(() => {
      for (let i = 0; i < 40; i++) {
        lumber.onMessage(client("a"), { action: "pull", side: i % 2 === 0 ? "left" : "right" }, lumberState);
      }
    });
    const lumberData = JSON.parse(player(lumberState, "a").gameData);
    const pairs = lumberData.teams[0].pairs;
    assert.ok(pairs <= 13, `lumber flood scored ${pairs}`);

    const potatoState = pair("Hot Potato");
    const potato = new HotPotato();
    potato.onInit(potatoState);
    const holder = JSON.parse(player(potatoState, "a").gameData).potatoHolderId as string;
    withClock(() => {
      for (let i = 0; i < 40; i++) {
        potato.onMessage(client(holder), { action: "pass" }, potatoState);
      }
    });
    const passes = JSON.parse(player(potatoState, "a").gameData).passCount;
    assert.ok(passes <= 25, `potato flood passed ${passes} times`);
  });
});

describe("hidden answers and sequences", () => {
  it("keeps Trivia answers off synced state until the reveal", async () => {
    await Trivia.ensurePool();
    const state = pair("Trivia");
    const game = new Trivia();
    game.onInit(state);
    await waitFor(() => typeof gameData(state).question === "string");

    const live = gameData(state);
    assert.equal(live.correctAnswer, undefined);
    assert.ok(Array.isArray(live.options));
    assert.equal(live.options.length, 4);

    const answer = live.options[0];
    game.onMessage(client("a"), { action: "answer", answer }, state);
    const after = gameData(state);
    if (after.isTransitioning) {
      assert.equal(typeof after.correctAnswer, "string");
    } else {
      assert.equal(after.isLockedOut, true);
      assert.equal(after.correctAnswer, undefined);
    }
  });

  it("keeps Math answers off synced state until the reveal", () => {
    const state = pair("Math Problem");
    const game = new MathProblem();
    game.onInit(state);
    const live = gameData(state);
    assert.equal(live.correct, undefined);
    assert.equal(live.correctAnswer, undefined);
    assert.equal(typeof live.question, "string");
    assert.equal(live.options.length, 4);

    const wrong = live.options[0];
    game.onMessage(client("a"), { action: "answer", answer: wrong }, state);
    const locked = gameData(state);
    if (!locked.isTransitioning) {
      assert.equal(locked.correctAnswer, undefined);
    }

    const other = pair("Math Problem");
    const solver = new MathProblem();
    solver.onInit(other);
    const puzzle = gameData(other);
    const correct = solveMathQuestion(puzzle.question);
    assert.equal(puzzle.options.includes(correct), true);
    solver.onMessage(client("a"), { action: "answer", answer: correct }, other);
    assert.equal(gameData(other).isTransitioning, true);
    assert.equal(gameData(other).correctAnswer, correct);
  });

  it("shows the Simon Says sequence during watch and hides it during input", async () => {
    const state = pair("Simon Says");
    const game = new SimonSays();
    game.onInit(state);
    const watching = gameData(state);
    assert.equal(watching.phase, "watch");
    assert.equal(Array.isArray(watching.sequence), true);
    assert.equal(watching.sequence.length, 1);

    await new Promise((resolve) => setTimeout(resolve, 1750 + 800 + 40));
    const input = gameData(state);
    assert.equal(input.phase, "input");
    assert.equal(input.sequence, undefined);
    assert.equal(input.sequenceLength, 1);

    const redacted = publicSimonSaysState({ phase: "input", sequence: [1, 2, 3], isGameOver: false });
    assert.equal(redacted.sequence, undefined);
    assert.equal(redacted.sequenceLength, 3);
    game.onEnd(state);
  });
});

describe("per-connection message rate limiter", () => {
  it("lets a normal burst through and disconnects a flood", () => {
    const room = new LobbyRoom();
    room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    room.replaceMessageRateLimiterForTests(new ConnectionMessageRateLimiter(5, 1));
    room.onCreate({});
    const fake = floodClient("flood-1");
    room.clients.push(fake as unknown as LobbyRoom["clients"][number]);
    room.onJoin(fake as unknown as Client, { name: "Flood" });

    for (let i = 0; i < 5; i++) {
      emit(room, "ready", fake, { isReady: false });
    }
    assert.equal(fake.left.length, 0);

    emit(room, "ready", fake, { isReady: true });
    assert.equal(fake.left.length, 1);
    assert.equal(fake.left[0]?.code, CloseCode.CONSENTED);
    assert.equal(fake.sent.some((entry) => entry.type === "rate_limited"), true);
    room.onDispose();
  });
});

describe("join throttling", { concurrency: 1 }, () => {
  afterEach(() => {
    resetJoinThrottleForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("ignores spoofed proxy headers unless TRUST_PROXY is on", () => {
    runWithSecurityConfig({ trustProxy: false }, () => {
      const spoofed = readClientIp({
        ip: "203.0.113.10",
        headers: new Headers({ "x-forwarded-for": "198.51.100.9" }),
      });
      assert.equal(spoofed, "203.0.113.10");
    });

    runWithSecurityConfig({ trustProxy: true }, () => {
      const trusted = readClientIp({
        ip: "203.0.113.10",
        headers: new Headers({ "x-forwarded-for": "198.51.100.9, 203.0.113.10" }),
      });
      assert.equal(trusted, "198.51.100.9");
    });
  });

  it("rejects excessive party joins per IP and per name, then recovers after the window", () => {
    runWithSecurityConfig({
      joinThrottleEnabled: true,
      joinMaxPerIp: 2,
      joinMaxPerAccount: 2,
      joinWindowMs: 1000,
    }, () => {
      resetJoinThrottleForTests();
      let now = 1_000_000;
      setJoinThrottleNowForTests(() => now);

      const room = new LobbyRoom();
      room.onCreate({});
      const context = { ip: "192.0.2.10", headers: new Headers() };

      assert.equal(room.onAuth(client("p1"), { name: "Ada" }, context), true);
      assert.equal(room.onAuth(client("p2"), { name: "Bea" }, context), true);
      assert.throws(
        () => room.onAuth(client("p3"), { name: "Cal" }, context),
        (error: unknown) => {
          assert.ok(error instanceof ServerError);
          assert.match(String(error.message), new RegExp(JOIN_RATE_LIMITED_CODE));
          return true;
        },
      );

      now += 1001;
      assert.equal(room.onAuth(client("p4"), { name: "Dee" }, context), true);
      room.onDispose();
    });
  });

  it("throttles online joins per account and cleans stale keys", async () => {
    await runWithSecurityConfig({
      joinThrottleEnabled: true,
      joinMaxPerIp: 50,
      joinMaxPerAccount: 2,
      joinWindowMs: 1000,
    }, async () => {
      resetJoinThrottleForTests();
      let now = 2_000_000;
      setJoinThrottleNowForTests(() => now);
      setOnlineJoinAuthForTests(async () => ({ userId: "user-throttle", displayName: "Ada" }));

      const room = new OnlineRoom();
      room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
      room.onCreate({});
      const context = { ip: "192.0.2.20", headers: new Headers() };

      await room.onAuth({ sessionId: "o1" } as Client, {}, context);
      await room.onAuth({ sessionId: "o2" } as Client, {}, context);
      await assert.rejects(
        () => room.onAuth({ sessionId: "o3" } as Client, {}, context),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, new RegExp(JOIN_RATE_LIMITED_CODE));
          return true;
        },
      );

      now += 1001;
      const auth = await room.onAuth({ sessionId: "o4" } as Client, {}, context);
      assert.equal(auth.userId, "user-throttle");

      now += 5000;
      resetJoinThrottleForTests();
      assert.deepEqual(joinThrottleSnapshot(), { ipKeys: 0, accountKeys: 0 });
      room.onDispose();
    });
  });
});

describe("limiter internals", () => {
  it("drops empty sliding-window keys and refills a token bucket", () => {
    let now = 0;
    const window = new SlidingWindowCounter(1000, 2, () => now);
    assert.equal(window.tryHit("a"), true);
    assert.equal(window.tryHit("a"), true);
    assert.equal(window.tryHit("a"), false);
    now = 1000;
    window.prune();
    assert.equal(window.size(), 0);

    now = 0;
    const bucket = new TokenBucketLimiter(2, 1, () => now);
    assert.equal(bucket.tryRemove("c").allowed, true);
    assert.equal(bucket.tryRemove("c").allowed, true);
    assert.equal(bucket.tryRemove("c").allowed, false);
    now = 1000;
    assert.equal(bucket.tryRemove("c").allowed, true);
    now = 70_000;
    bucket.prune();
    assert.equal(bucket.size(), 0);
  });
});

interface FloodClient {
  sessionId: string;
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; data?: string }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
}

function floodClient(id: string): FloodClient {
  return {
    sessionId: id,
    sent: [],
    left: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave(code, data) {
      this.left.push({ code, data });
    },
  };
}

function emit(room: LobbyRoom, type: string, client: FloodClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, client, message);
}

function solveMathQuestion(question: string): number {
  const match = question.match(/^(-?\d+)\s*([+\-×÷])\s*(-?\d+)$/);
  if (!match) throw new Error(`unparsed math question ${question}`);
  const left = Number(match[1]);
  const right = Number(match[3]);
  switch (match[2]) {
    case "+": return left + right;
    case "-": return left - right;
    case "×": return left * right;
    case "÷": return left / right;
    default: throw new Error(`unknown operator ${match[2]}`);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
