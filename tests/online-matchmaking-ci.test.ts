import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { matchMaker } from "@colyseus/core";
import {
  COUNTDOWN_CANCEL_NEW_PLAYER,
  COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS,
  ONLINE_IDLE_KICK_CODE,
} from "../src/online/onlineConstants";
import { SimulatedPlayer } from "../src/sim/simulatedPlayer";
import {
  connectSimPlayers,
  delay,
  leaveAll,
  liveOnlineRoom,
  startEphemeralOnlineServer,
  stopEphemeralOnlineServer,
  waitFor,
  type EphemeralOnlineServer,
} from "./onlineHarness";

describe("online matchmaking CI scenarios", () => {
  let harness: EphemeralOnlineServer;
  let players: SimulatedPlayer[] = [];

  before(async () => {
    harness = await startEphemeralOnlineServer({
      startCountdownMs: 250,
      fullRoomCountdownMs: 150,
      readyDeadlineMs: 220,
      readyGateMs: 80,
    });
  });

  after(async () => {
    await leaveAll(players);
    await stopEphemeralOnlineServer(harness);
  });

  afterEach(async () => {
    await leaveAll(players);
    players = [];
    await delay(40);
  });

  it("starts a 3-player match after ready-up, countdown, then locks the room", async () => {
    players = await connectSimPlayers(harness, 3, { prefix: "three", behavior: "ready" });
    const room = liveOnlineRoom(players[0].roomId);
    await waitFor(() => room.state.startsAt > 0, 2000, "3-player countdown");
    assert.equal(room.locked, false);
    await waitFor(() => room.state.phase === "chart" && room.locked === true, 2000, "3-player match start");
    const listing = await matchMaker.getRoomById(room.roomId);
    assert.equal(listing.locked, true);
    assert.equal(room.state.startsAt, 0);
  });

  it("starts a full 12-player room on the short full-room countdown and locks", async () => {
    players = await connectSimPlayers(harness, 12, { prefix: "full", behavior: "ready" });
    const room = liveOnlineRoom(players[0].roomId);
    await waitFor(() => room.clients.length === 12 && room.state.startsAt > 0, 3000, "12-player countdown");
    const remaining = room.state.startsAt - Date.now();
    assert.ok(remaining <= 200, `full-room countdown should be short, remaining=${remaining}`);
    await waitFor(() => room.state.phase === "chart" && room.locked === true, 2000, "12-player match start");
    const listing = await matchMaker.getRoomById(room.roomId);
    assert.equal(listing.locked, true);
  });

  it("cancels the 5s-style countdown when a new player joins", async () => {
    players = await connectSimPlayers(harness, 3, { prefix: "join", behavior: "ready" });
    const room = liveOnlineRoom(players[0].roomId);
    await waitFor(() => room.state.startsAt > 0, 2000, "countdown before late join");
    const late = (await connectSimPlayers(harness, 1, { prefix: "late", behavior: "idle", startIndex: 3 }))[0];
    players.push(late);
    await waitFor(() => room.state.startsAt === 0 && room.state.phase === "lobby", 2000, "countdown cancel on join");
    assert.equal(room.locked, false);
    assert.equal(room.state.players.size, 4);
    assert.equal(COUNTDOWN_CANCEL_NEW_PLAYER, "A new player joined");
  });

  it("cancels countdown and waits when a leaver drops the room below 3", async () => {
    players = await connectSimPlayers(harness, 3, { prefix: "leave", behavior: "ready" });
    const room = liveOnlineRoom(players[0].roomId);
    await waitFor(() => room.state.startsAt > 0, 2000, "countdown before leave");
    await players[2].leave();
    players = players.slice(0, 2);
    await waitFor(
      () => room.state.startsAt === 0 && room.state.phase === "lobby" && room.state.connectedCount === 2,
      2000,
      "countdown cancel below 3",
    );
    assert.equal(room.locked, false);
    await delay(300);
    assert.equal(room.state.phase, "lobby");
    assert.equal(COUNTDOWN_CANCEL_WAITING_FOR_PLAYERS, "Waiting for more players");
  });

  it("kicks an unready player past readyDeadlineAt with close code 4011", async () => {
    players = await connectSimPlayers(harness, 1, { prefix: "idle", behavior: "idle" });
    const idle = players[0];
    const room = liveOnlineRoom(idle.roomId);
    await waitFor(() => (room.state.players.get(idle.sessionId)?.readyDeadlineAt ?? 0) > 0, 1000, "ready deadline");
    await waitFor(() => idle.leaveCode === ONLINE_IDLE_KICK_CODE, 2000, "idle kick");
    assert.equal(ONLINE_IDLE_KICK_CODE, 4011);
    assert.equal(idle.idleKicked, true);
    assert.equal(idle.leaveCode, 4011);
  });

  it("blocks rejoin with REQUEUE_COOLDOWN after 3 idle kicks", async () => {
    const userId = "cooldown-ci-user";
    const displayName = "CoolAda";
    for (let strike = 1; strike <= 3; strike++) {
      const idle = new SimulatedPlayer({
        url: harness.url,
        userId,
        displayName,
        behavior: "idle",
        log: () => undefined,
      });
      await idle.join();
      players.push(idle);
      await waitFor(() => idle.leaveCode === ONLINE_IDLE_KICK_CODE, 2000, `idle kick ${strike}`);
    }

    const blocked = new SimulatedPlayer({
      url: harness.url,
      userId,
      displayName,
      behavior: "idle",
      log: () => undefined,
    });
    await assert.rejects(
      () => blocked.join(),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /REQUEUE_COOLDOWN/);
        return true;
      },
    );
  });
});
