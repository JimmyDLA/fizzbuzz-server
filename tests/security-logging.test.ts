import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { LobbyRoom, RECONNECT_GRACE_SECONDS } from "../src/rooms/LobbyRoom";
import {
  ONLINE_IN_MATCH_RECONNECT_GRACE_SEC,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
} from "../src/rooms/OnlineRoom";
import {
  REDACTED_LOG_VALUE,
  isSensitiveLogKey,
  redactSensitiveForLog,
} from "../src/security/redactSensitive";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";

const ACCESS_TOKEN = "header.payload.signature";
const REFRESH_TOKEN = "refresh-secret-value";
const PASSWORD = "hunter2-secret";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  reconnectionToken?: string;
  send(type?: string, payload?: unknown): void;
  enqueueRaw(): void;
}

function partyClient(id: string): FakeClient {
  return {
    sessionId: id,
    send() {},
    enqueueRaw() {},
  };
}

function onlineClient(id: string, name: string): FakeClient {
  return {
    sessionId: id,
    auth: { userId: `user-${id}`, displayName: name },
    send() {},
    enqueueRaw() {},
  };
}

function bootPartyRoom(): LobbyRoom {
  const room = new LobbyRoom();
  room.broadcast = (() => undefined) as LobbyRoom["broadcast"];
  void room.onCreate({});
  return room;
}

function bootOnlineRoom(): OnlineRoom {
  const room = new OnlineRoom();
  room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
  void room.onCreate({});
  return room;
}

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(formatLogArg).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = original;
    },
  };
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function serializedLogs(lines: string[]): string {
  return lines.join("\n");
}

function graceTimeoutMs(room: OnlineRoom | LobbyRoom, sessionId: string): number | undefined {
  return (room as unknown as {
    _reservedSeatTimeouts?: Record<string, { _idleTimeout?: number }>;
  })._reservedSeatTimeouts?.[sessionId]?._idleTimeout;
}

function expireGrace(room: OnlineRoom | LobbyRoom, sessionId: string): void {
  const internal = room as unknown as {
    _reconnections?: Record<string, [string, { reject: (value: boolean) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  };
  const pending = internal._reconnections ?? {};
  const timers = internal._reservedSeatTimeouts ?? {};
  const timer = timers[sessionId];
  const match = Object.values(pending).find((entry) => entry[0] === sessionId);
  assert.ok(match, "grace reservation was not armed");
  match[1].reject(false);
  if (timer) clearTimeout(timer);
}

function addOnlinePlayer(room: OnlineRoom, id: string, name: string): FakeClient {
  const fake = onlineClient(id, name);
  room.onJoin(fake as unknown as Client, { name: "Ignored Spoof" });
  if (!room.clients.some((entry) => entry.sessionId === id)) {
    room.clients.push(fake as unknown as OnlineRoom["clients"][number]);
  }
  return fake;
}

function emit(room: OnlineRoom, type: string, client: FakeClient, message?: unknown): void {
  (room as unknown as {
    onMessageEvents: { emit: (event: string, ...args: unknown[]) => void };
  }).onMessageEvents.emit(type, client, message);
}

function advanceClock(room: OnlineRoom, ms: number): void {
  const clock = room.clock as unknown as { now: () => number; currentTime: number; tick: () => void };
  const target = clock.currentTime + ms;
  clock.now = () => target;
  clock.tick();
}

function startMatch(room: OnlineRoom, clients: FakeClient[]): void {
  for (const client of clients) emit(room, "ready", client, { isReady: true });
  advanceClock(room, ONLINE_START_COUNTDOWN_MS);
  assert.equal(room.state.phase, "chart");
}

describe("join log redaction", () => {
  it("marks auth, token, and secret keys as sensitive", () => {
    for (const key of [
      "accessToken",
      "refreshToken",
      "token",
      "authorization",
      "password",
      "secret",
      "jwt",
    ]) {
      assert.equal(isSensitiveLogKey(key), true, key);
    }
    assert.equal(isSensitiveLogKey("name"), false);
    assert.equal(isSensitiveLogKey("category"), false);
  });

  it("redacts sensitive keys and token-shaped values without mutating the input", () => {
    const options = {
      name: "Ada",
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      token: "plain-token",
      authorization: "Bearer abc.def.ghi",
      password: PASSWORD,
      nested: { jwt: ACCESS_TOKEN, keep: "ok" },
    };
    const redacted = redactSensitiveForLog(options) as Record<string, unknown>;
    assert.equal(options.accessToken, ACCESS_TOKEN);
    assert.equal(redacted.name, "Ada");
    assert.equal(redacted.accessToken, REDACTED_LOG_VALUE);
    assert.equal(redacted.refreshToken, REDACTED_LOG_VALUE);
    assert.equal(redacted.token, REDACTED_LOG_VALUE);
    assert.equal(redacted.authorization, REDACTED_LOG_VALUE);
    assert.equal(redacted.password, REDACTED_LOG_VALUE);
    assert.deepEqual(redacted.nested, { jwt: REDACTED_LOG_VALUE, keep: "ok" });
    const serialized = JSON.stringify(redacted);
    assert.equal(serialized.includes(ACCESS_TOKEN), false);
    assert.equal(serialized.includes(REFRESH_TOKEN), false);
    assert.equal(serialized.includes(PASSWORD), false);
  });

  it("keeps party join logs free of raw access tokens", () => {
    const room = bootPartyRoom();
    const client = partyClient("party-join");
    const captured = captureConsole();
    try {
      room.onJoin(client as unknown as Client, {
        name: "Ada",
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        password: PASSWORD,
      });
    } finally {
      captured.restore();
    }
    const output = serializedLogs(captured.lines);
    assert.match(output, /party-join joined!/);
    assert.equal(output.includes(ACCESS_TOKEN), false);
    assert.equal(output.includes(REFRESH_TOKEN), false);
    assert.equal(output.includes(PASSWORD), false);
    assert.equal(output.includes(REDACTED_LOG_VALUE), true);
    assert.equal(output.includes("Ada"), true);
  });

  it("keeps online join logs free of raw access tokens", () => {
    const room = bootOnlineRoom();
    const client = onlineClient("online-join", "Bea");
    const captured = captureConsole();
    try {
      room.onJoin(client as unknown as Client, {
        accessToken: ACCESS_TOKEN,
        token: ACCESS_TOKEN,
        authorization: `Bearer ${ACCESS_TOKEN}`,
        refreshToken: REFRESH_TOKEN,
      });
    } finally {
      captured.restore();
    }
    const output = serializedLogs(captured.lines);
    assert.match(output, /online-join joined!/);
    assert.equal(output.includes(ACCESS_TOKEN), false);
    assert.equal(output.includes(REFRESH_TOKEN), false);
    assert.equal(output.includes(REDACTED_LOG_VALUE), true);
  });
});

describe("disconnect timeout logs", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
  });

  it("logs the 120s party reconnect grace", async () => {
    const room = bootPartyRoom();
    const client = partyClient("party-1");
    client.reconnectionToken = "party-grace";
    room.clients.push(client as unknown as LobbyRoom["clients"][number]);
    room.onJoin(client as unknown as Client, { name: "Ada" });
    const index = room.clients.findIndex((entry) => entry.sessionId === "party-1");
    if (index >= 0) room.clients.splice(index, 1);

    const captured = captureConsole();
    const pending = room.onLeave(client as unknown as Client, 1006);
    await Promise.resolve();
    try {
      const output = serializedLogs(captured.lines);
      assert.match(output, /party-1 abnormal leave! Waiting 120s\.\.\./);
      assert.equal(graceTimeoutMs(room, "party-1"), RECONNECT_GRACE_SECONDS * 1000);
    } finally {
      captured.restore();
      expireGrace(room, "party-1");
      await pending;
    }
  });

  it("logs the 15s online ready-up reconnect grace instead of 120s", async () => {
    const room = bootOnlineRoom();
    const client = addOnlinePlayer(room, "ready-1", "Ada");
    client.reconnectionToken = "ready-grace";
    const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
    if (index >= 0) room.clients.splice(index, 1);

    const captured = captureConsole();
    const pending = room.onLeave(client as unknown as Client, 1006);
    await Promise.resolve();
    try {
      const output = serializedLogs(captured.lines);
      assert.match(output, /ready-1 abnormal leave! Waiting 15s\.\.\./);
      assert.equal(output.includes("Waiting 120s"), false);
      assert.equal(graceTimeoutMs(room, "ready-1"), ONLINE_READY_DISCONNECT_GRACE_SEC * 1000);
    } finally {
      captured.restore();
      expireGrace(room, "ready-1");
      await pending;
    }
  });

  it("logs the 30s online in-match reconnect grace instead of 120s", async () => {
    const room = bootOnlineRoom();
    // Four seats keep the match alive after one drop (online floor is 3).
    const clients = ["p1", "p2", "p3", "p4"].map((id, index) => addOnlinePlayer(room, id, `Player ${index + 1}`));
    startMatch(room, clients);

    const dropped = clients[0];
    dropped.reconnectionToken = "match-grace";
    const index = room.clients.findIndex((entry) => entry.sessionId === dropped.sessionId);
    if (index >= 0) room.clients.splice(index, 1);

    const captured = captureConsole();
    const pending = room.onLeave(dropped as unknown as Client, 1006);
    await Promise.resolve();
    try {
      const output = serializedLogs(captured.lines);
      assert.match(output, /p1 abnormal leave! Waiting 30s\.\.\./);
      assert.equal(output.includes("Waiting 120s"), false);
      assert.equal(graceTimeoutMs(room, "p1"), ONLINE_IN_MATCH_RECONNECT_GRACE_SEC * 1000);
    } finally {
      captured.restore();
      expireGrace(room, "p1");
      await pending;
    }
  });
});
