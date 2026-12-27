import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  ONLINE_LOG_ALLOWED_KEYS,
  ONLINE_LOG_EVENTS,
  buildOnlineLogLine,
  formatOnlineLogLine,
  logOnlineEvent,
  onlineLogContainsPii,
  resetOnlineLoggerForTests,
  setOnlineLogNowForTests,
  setOnlineLogSinkForTests,
  type OnlineLogEvent,
  type OnlineLogInput,
} from "../src/online/onlineLogger";

const FIXED_NOW = Date.parse("2026-12-20T09:05:00.000Z");

afterEach(() => {
  resetOnlineLoggerForTests();
});

function captureLogs(): string[] {
  const lines: string[] = [];
  setOnlineLogSinkForTests((line) => {
    lines.push(line);
  });
  setOnlineLogNowForTests(() => FIXED_NOW);
  return lines;
}

function parseLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

function assertRequiredShape(parsed: Record<string, unknown>, event: OnlineLogEvent): void {
  assert.equal(parsed.ts, "2026-12-20T09:05:00.000Z");
  assert.equal(parsed.event, event);
  assert.equal("roomId" in parsed, true);
  assert.equal("userId" in parsed, true);
  assert.equal(parsed.roomId === null || typeof parsed.roomId === "string", true);
  assert.equal(parsed.userId === null || typeof parsed.userId === "string", true);
  for (const key of Object.keys(parsed)) {
    assert.equal(
      (ONLINE_LOG_ALLOWED_KEYS as readonly string[]).includes(key),
      true,
      `unexpected log key ${key}`,
    );
  }
  assert.equal(onlineLogContainsPii(JSON.stringify(parsed)), false);
}

describe("online structured logger", () => {
  it("emits the required keys for every lifecycle event", () => {
    const lines = captureLogs();
    const samples: OnlineLogInput[] = [
      { event: "join", roomId: "room-1", userId: "user-1" },
      { event: "leave", roomId: "room-1", userId: "user-1", reason: "voluntary" },
      { event: "kick", roomId: "room-1", userId: "user-1", reason: "idle" },
      {
        event: "start",
        roomId: "room-1",
        userId: null,
        lobbySize: 4,
        waitMs: 1250,
        matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
      {
        event: "end",
        roomId: "room-1",
        userId: null,
        outcome: "completed",
        endedEarly: false,
        matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        roundsPlayed: 10,
        playerCount: 4,
      },
      {
        event: "report_sent",
        roomId: "room-1",
        userId: "user-1",
        matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        reason: "harassment",
      },
    ];

    for (const sample of samples) {
      const logged = logOnlineEvent(sample);
      assert.ok(logged);
    }

    assert.equal(lines.length, ONLINE_LOG_EVENTS.length);
    for (const [index, event] of ONLINE_LOG_EVENTS.entries()) {
      const parsed = parseLine(lines[index]!);
      assertRequiredShape(parsed, event);
      assert.equal(lines[index]!.includes("\n"), false);
    }
  });

  it("includes leave/kick reasons, lobbySize, waitMs, and completed vs endedEarly", () => {
    captureLogs();

    const leave = logOnlineEvent({
      event: "leave",
      roomId: "room-1",
      userId: "user-2",
      reason: "timeout",
    });
    assert.equal(leave?.reason, "timeout");

    const kick = logOnlineEvent({
      event: "kick",
      roomId: "room-1",
      userId: "user-2",
      reason: "idle",
    });
    assert.equal(kick?.reason, "idle");

    const start = logOnlineEvent({
      event: "start",
      roomId: "room-1",
      userId: null,
      lobbySize: 3,
      waitMs: 4000,
    });
    assert.equal(start?.lobbySize, 3);
    assert.equal(start?.waitMs, 4000);
    assert.equal(start?.userId, null);

    const completed = logOnlineEvent({
      event: "end",
      roomId: "room-1",
      userId: null,
      outcome: "completed",
      endedEarly: false,
    });
    assert.equal(completed?.outcome, "completed");
    assert.equal(completed?.endedEarly, false);

    const early = logOnlineEvent({
      event: "end",
      roomId: "room-1",
      userId: null,
      outcome: "endedEarly",
      endedEarly: true,
    });
    assert.equal(early?.outcome, "endedEarly");
    assert.equal(early?.endedEarly, true);
  });

  it("always writes roomId and userId, using null outside a player or room", () => {
    const report = buildOnlineLogLine({
      event: "report_sent",
      userId: "user-9",
    });
    assert.equal(report?.roomId, null);
    assert.equal(report?.userId, "user-9");

    const start = buildOnlineLogLine({
      event: "start",
      roomId: "room-9",
      lobbySize: 5,
      waitMs: 10,
    });
    assert.equal(start?.roomId, "room-9");
    assert.equal(start?.userId, null);
  });

  it("never emits emails, tokens, passwords, display names, IPs, or arbitrary extra keys", () => {
    const lines = captureLogs();
    const dirty = {
      event: "join",
      roomId: "room-1",
      userId: "user-1",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
      name: "Ada",
      password: "hunter2",
      token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb",
      jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb",
      authorization: "Bearer secret-token",
      ip: "203.0.113.10",
      ipAddress: "203.0.113.10",
      note: "left the match on purpose",
      details: "free text report",
      extra: "should-not-appear",
    } as OnlineLogInput;

    const formatted = formatOnlineLogLine(dirty);
    assert.ok(formatted);
    logOnlineEvent(dirty);

    const parsed = parseLine(formatted);
    assertRequiredShape(parsed, "join");
    assert.deepEqual(Object.keys(parsed).sort(), ["event", "roomId", "ts", "userId"]);
    assert.equal(formatted.includes("ada@example.com"), false);
    assert.equal(formatted.includes("Ada Lovelace"), false);
    assert.equal(formatted.includes("hunter2"), false);
    assert.equal(formatted.includes("Bearer"), false);
    assert.equal(formatted.includes("203.0.113.10"), false);
    assert.equal(formatted.includes("left the match on purpose"), false);
    assert.equal(formatted.includes("should-not-appear"), false);
    assert.equal(lines[0], formatted);
  });

  it("drops PII-shaped values even when they are stuffed into allowed keys", () => {
    const line = buildOnlineLogLine({
      event: "leave",
      roomId: "ada@example.com",
      userId: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb",
      reason: "player said ada@example.com cheated",
    });
    assert.equal(line?.roomId, null);
    assert.equal(line?.userId, null);
    assert.equal(line?.reason, undefined);
    assert.equal(JSON.stringify(line).includes("@"), false);
  });

  it("rejects unknown events instead of writing a partial line", () => {
    const lines = captureLogs();
    const logged = logOnlineEvent({
      event: "debug" as OnlineLogEvent,
      roomId: "room-1",
      userId: "user-1",
    });
    assert.equal(logged, null);
    assert.equal(lines.length, 0);
  });
});
