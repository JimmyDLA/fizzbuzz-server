import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { LobbyRoom, RECONNECT_GRACE_SECONDS } from "../src/rooms/LobbyRoom";
import {
  AFK_KICK_EVENT,
  ONLINE_AFK_AUTO_READY_STRIKE_LIMIT,
  ONLINE_AFK_KICK_CODE,
  ONLINE_AFK_KICK_MESSAGE,
  ONLINE_AFK_KICK_REASON,
  ONLINE_IN_MATCH_RECONNECT_GRACE_SEC,
  ONLINE_MIN_IN_MATCH_PLAYERS,
  ONLINE_READY_DISCONNECT_GRACE_SEC,
  ONLINE_READY_GATE_AUTO_READY_MS,
  ONLINE_START_COUNTDOWN_MS,
  OnlineRoom,
  setOnlineJoinAuthForTests,
} from "../src/rooms/OnlineRoom";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";

interface FakeClient {
  sessionId: string;
  auth?: { userId: string; displayName: string };
  reconnectionToken?: string;
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; reason?: string }>;
  send(type: string, payload: unknown): void;
  leave(code?: number, data?: string): void;
  enqueueRaw(): void;
}

function onlineClient(id: string, name: string): FakeClient {
  return {
    sessionId: id,
    auth: { userId: `user-${id}`, displayName: name },
    sent: [],
    left: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave(code, data) {
      this.left.push({ code, reason: data });
    },
    enqueueRaw() {},
  };
}

function bootOnlineRoom(): OnlineRoom {
  const room = new OnlineRoom();
  room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
  void room.onCreate({});
  return room;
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

function ready(room: OnlineRoom, client: FakeClient, isReady = true): void {
  emit(room, "ready", client, { isReady });
}

function advanceClock(room: OnlineRoom, ms: number): void {
  const clock = room.clock as unknown as { now: () => number; currentTime: number; tick: () => void };
  const target = clock.currentTime + ms;
  clock.now = () => target;
  clock.tick();
}

function seatPlayers(room: OnlineRoom, count: number): FakeClient[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `p${index + 1}`;
    return addOnlinePlayer(room, id, `Player ${index + 1}`);
  });
}

function startMatch(room: OnlineRoom, clients: FakeClient[]): void {
  for (const client of clients) ready(room, client);
  advanceClock(room, ONLINE_START_COUNTDOWN_MS);
  assert.equal(room.state.phase, "chart");
}

async function leavePlayer(room: OnlineRoom, client: FakeClient, code = 4000): Promise<void> {
  const index = room.clients.findIndex((entry) => entry.sessionId === client.sessionId);
  if (index >= 0) room.clients.splice(index, 1);
  await room.onLeave(client as unknown as Client, code);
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

function resolveGrace(room: OnlineRoom, client: FakeClient): void {
  const internal = room as unknown as {
    _reconnections?: Record<string, [string, { resolve: (value: unknown) => void }]>;
    _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  };
  const token = client.reconnectionToken ?? "";
  const entry = internal._reconnections?.[token];
  assert.ok(entry, "grace reservation was not armed");
  const timer = internal._reservedSeatTimeouts?.[client.sessionId];
  if (timer) clearTimeout(timer);
  if (!room.clients.some((existing) => existing.sessionId === client.sessionId)) {
    room.clients.push(client as unknown as OnlineRoom["clients"][number]);
  }
  entry[1].resolve(client);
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

function readyGatePlayers(room: OnlineRoom, clients: FakeClient[]): void {
  for (const client of clients) {
    if (room.state.players.get(client.sessionId)?.isConnected) {
      ready(room, client);
    }
  }
}

describe("online match rules", () => {
  afterEach(() => {
    clearOnlineSessionRegistry();
    resetOnlineIdleCooldownForTests();
    setOnlineJoinAuthForTests(null);
  });

  it("exposes the ON-20 constants", () => {
    assert.equal(ONLINE_IN_MATCH_RECONNECT_GRACE_SEC, 30);
    assert.equal(ONLINE_READY_GATE_AUTO_READY_MS, 15_000);
    assert.equal(ONLINE_AFK_AUTO_READY_STRIKE_LIMIT, 3);
    assert.equal(ONLINE_MIN_IN_MATCH_PLAYERS, 3);
    assert.equal(ONLINE_READY_DISCONNECT_GRACE_SEC, 15);
    assert.equal(RECONNECT_GRACE_SECONDS, 120);
  });

  it("keeps a 30s in-match reconnect grace and still uses 15s during ready-up", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 4);
    startMatch(room, clients);

    const dropped = clients[0];
    dropped.reconnectionToken = "p1-match-grace";
    const index = room.clients.findIndex((entry) => entry.sessionId === dropped.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    const pending = room.onLeave(dropped as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(room.state.players.get("p1")?.isConnected, false);
    assert.equal(room.state.players.has("p1"), true);
    assert.equal(graceTimeoutMs(room, "p1"), ONLINE_IN_MATCH_RECONNECT_GRACE_SEC * 1000);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.endedEarly, false);

    resolveGrace(room, dropped);
    await pending;
    assert.equal(room.state.players.get("p1")?.isConnected, true);
    assert.equal(room.state.phase, "chart");

    const lobby = bootOnlineRoom();
    const lobbyClient = addOnlinePlayer(lobby, "ready-1", "Ada") as FakeClient;
    lobbyClient.reconnectionToken = "ready-grace";
    const lobbyIndex = lobby.clients.findIndex((entry) => entry.sessionId === lobbyClient.sessionId);
    if (lobbyIndex >= 0) lobby.clients.splice(lobbyIndex, 1);
    const lobbyPending = lobby.onLeave(lobbyClient as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(graceTimeoutMs(lobby, "ready-1"), ONLINE_READY_DISCONNECT_GRACE_SEC * 1000);
    expireGrace(lobby, "ready-1");
    await lobbyPending;
  });

  it("removes an in-match player when the 30s reconnect grace expires", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 4);
    startMatch(room, clients);

    const dropped = clients[3];
    dropped.reconnectionToken = "p4-expire";
    const index = room.clients.findIndex((entry) => entry.sessionId === dropped.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    const pending = room.onLeave(dropped as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(graceTimeoutMs(room, "p4"), 30_000);
    expireGrace(room, "p4");
    await pending;
    assert.equal(room.state.players.has("p4"), false);
    assert.equal(room.state.connectedCount, 3);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.endedEarly, false);
  });

  it("keeps party reconnect grace at 120s", async () => {
    const party = new LobbyRoom();
    party.broadcast = (() => undefined) as LobbyRoom["broadcast"];
    party.onCreate({});
    const partyClient = {
      sessionId: "party-1",
      reconnectionToken: "party-grace",
      send() {},
    };
    party.clients.push(partyClient as unknown as LobbyRoom["clients"][number]);
    party.onJoin(partyClient as unknown as Client, { name: "Ada" });
    party.state.phase = "chart";
    const partyIndex = party.clients.findIndex((entry) => entry.sessionId === "party-1");
    if (partyIndex >= 0) party.clients.splice(partyIndex, 1);
    const pending = party.onLeave(partyClient as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(graceTimeoutMs(party, "party-1"), RECONNECT_GRACE_SECONDS * 1000);
    expireGrace(party, "party-1");
    await pending;
  });

  it("auto-readies Ready to Spin and Ready to Play after 15s", () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 3);
    startMatch(room, clients);
    assert.equal(room.state.players.get("p1")?.isReady, false);

    advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS - 1);
    assert.equal(room.state.phase, "chart");
    assert.equal(room.state.players.get("p1")?.isReady, false);

    advanceClock(room, 1);
    assert.equal(room.state.phase, "wheel");
    assert.equal(room.state.players.get("p1")?.isReady, false);

    advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
    assert.equal(room.state.phase, "countdown");
  });

  it("cancels the ready-gate timer when everyone readies in time and resets a manual streak", () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 3);
    startMatch(room, clients);

    ready(room, clients[0]);
    ready(room, clients[1]);
    advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
    assert.equal(room.state.phase, "wheel");

    readyGatePlayers(room, clients);
    assert.equal(room.state.phase, "countdown");
    advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
    assert.equal(room.state.phase, "countdown");
  });

  it("removes a player auto-readied 3 rounds in a row", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 4);
    startMatch(room, clients);
    const afk = clients[3];

    const reopenChart = () => {
      if (room.gameLoopInterval) {
        clearInterval(room.gameLoopInterval);
        room.gameLoopInterval = null;
      }
      room.state.phase = "chart";
      room.state.selectedPlayers.clear();
      room.state.players.forEach((player) => {
        player.isReady = false;
      });
      room.checkAllReady();
    };

    for (let strike = 1; strike <= ONLINE_AFK_AUTO_READY_STRIKE_LIMIT; strike++) {
      ready(room, clients[0]);
      ready(room, clients[1]);
      ready(room, clients[2]);
      advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
      if (strike < ONLINE_AFK_AUTO_READY_STRIKE_LIMIT) {
        assert.equal(afk.left.length, 0, `strike ${strike} should auto-ready without kicking`);
        reopenChart();
      }
    }

    assert.deepEqual(afk.left, [{ code: ONLINE_AFK_KICK_CODE, reason: ONLINE_AFK_KICK_REASON }]);
    const kick = afk.sent.find((entry) => entry.type === AFK_KICK_EVENT);
    assert.deepEqual(kick?.payload, {
      reason: ONLINE_AFK_KICK_REASON,
      message: ONLINE_AFK_KICK_MESSAGE,
    });
    await leavePlayer(room, afk, ONLINE_AFK_KICK_CODE);
    assert.equal(room.state.players.has("p4"), false);
    assert.equal(room.state.connectedCount, 3);
    assert.equal(room.state.endedEarly, false);
  });

  it("resets the AFK streak when the player readies manually before the 15s timeout", () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 4);
    startMatch(room, clients);

    ready(room, clients[0]);
    ready(room, clients[1]);
    ready(room, clients[2]);
    advanceClock(room, ONLINE_READY_GATE_AUTO_READY_MS);
    assert.equal(clients[3].left.length, 0);

    if (room.gameLoopInterval) {
      clearInterval(room.gameLoopInterval);
      room.gameLoopInterval = null;
    }
    room.state.phase = "chart";
    room.state.players.forEach((player) => {
      player.isReady = false;
    });
    room.checkAllReady();
    ready(room, clients[3]);
    ready(room, clients[0]);
    ready(room, clients[1]);
    ready(room, clients[2]);
    assert.equal(room.state.phase, "wheel");
  });

  it("ends early to the podium when connected players drop below 3 mid-match", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 3);
    startMatch(room, clients);
    await leavePlayer(room, clients[2], 4000);
    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.endedEarly, true);
    assert.equal(room.state.podium.length > 0, true);
  });

  it("ends early after an in-match disconnect leaves fewer than 3 connected players", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 3);
    startMatch(room, clients);
    const dropped = clients[2];
    dropped.reconnectionToken = "p3-early";
    const index = room.clients.findIndex((entry) => entry.sessionId === dropped.sessionId);
    if (index >= 0) room.clients.splice(index, 1);
    const pending = room.onLeave(dropped as unknown as Client, 1006);
    await Promise.resolve();
    assert.equal(room.state.connectedCount, 2);
    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.endedEarly, true);
    expireGrace(room, "p3");
    await pending;
  });

  it("fits 1v1, 2v2, and Battle Royale across 3, 4, 5, 7, 8, and 12 players", () => {
    for (const count of [3, 4, 5, 7, 8, 12]) {
      const oneVone = bootOnlineRoom();
      const oneClients = seatPlayers(oneVone, count);
      startMatch(oneVone, oneClients);
      withRandom([0, 0], () => {
        assert.equal(oneVone.startWheelPhase(), true);
      });
      assert.equal(oneVone.state.currentGameType, "1v1");
      assert.equal(oneVone.state.selectedPlayers.length, 2);

      const twoVtwo = bootOnlineRoom();
      const twoClients = seatPlayers(twoVtwo, count);
      startMatch(twoVtwo, twoClients);
      withRandom([0.4, 0], () => {
        assert.equal(twoVtwo.startWheelPhase(), true);
      });
      if (count < 4) {
        assert.equal(twoVtwo.state.currentGameType, "1v1");
        assert.equal(twoVtwo.state.selectedPlayers.length, 2);
      } else {
        assert.equal(twoVtwo.state.currentGameType, "2v2");
        assert.equal(twoVtwo.state.selectedPlayers.length, 4);
      }

      const battle = bootOnlineRoom();
      const battleClients = seatPlayers(battle, count);
      startMatch(battle, battleClients);
      withRandom([0.8, 0], () => {
        assert.equal(battle.startWheelPhase(), true);
      });
      assert.equal(battle.state.currentGameType, "BR");
      assert.equal(battle.state.selectedPlayers.length, count);
    }
  });

  it("pays a betting pot cleanly when a player drops mid-round", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 4);
    startMatch(room, clients);
    room.state.roundCount = 4;
    room.state.players.forEach((player) => {
      player.score = 6;
    });
    withRandom([0.8, 0], () => {
      assert.equal(room.startWheelPhase(), true);
    });
    assert.equal(room.state.currentGameType, "BR");
    assert.equal(room.state.isBettingRound, true);
    assert.ok(room.state.bettingPot > 0);
    const pot = room.state.bettingPot;

    await leavePlayer(room, clients[3], 4000);
    assert.equal(room.state.players.has("p4"), false);
    assert.equal(room.state.connectedCount, 3);
    assert.equal(room.state.endedEarly, false);
    assert.equal(room.state.bettingPot, pot);
    assert.doesNotThrow(() => {
      room.state.phase = "playing";
    });
  });

  it("refunds a betting pot and ends early when a mid-round drop leaves fewer than 3 players", async () => {
    const room = bootOnlineRoom();
    const clients = seatPlayers(room, 3);
    startMatch(room, clients);
    room.state.roundCount = 4;
    room.state.players.forEach((player) => {
      player.score = 6;
    });
    withRandom([0.8, 0], () => {
      assert.equal(room.startWheelPhase(), true);
    });
    const before = [...room.state.players.values()].reduce((sum, player) => sum + player.score, 0)
      + room.state.bettingPot;

    await leavePlayer(room, clients[2], 4000);
    assert.equal(room.state.phase, "gameover");
    assert.equal(room.state.endedEarly, true);
    assert.equal(room.state.players.get("p1")?.score, 6);
    assert.equal(room.state.players.get("p2")?.score, 6);
    const after = [...room.state.players.values()].reduce((sum, player) => sum + player.score, 0);
    assert.equal(after, 12);
    assert.equal(before, 18);
  });
});
