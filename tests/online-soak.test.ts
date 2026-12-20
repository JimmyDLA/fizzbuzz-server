import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SimulatedPlayer } from "../src/sim/simulatedPlayer";
import {
  connectSimPlayers,
  delay,
  leaveAll,
  liveOnlineRoom,
  onlineRoomListings,
  startEphemeralOnlineServer,
  stopEphemeralOnlineServer,
  waitFor,
  type EphemeralOnlineServer,
} from "./onlineHarness";

const SOAK_PLAYERS = 100;

describe("online 100-player soak", () => {
  let harness: EphemeralOnlineServer;
  const rejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    rejections.push(reason);
  };

  before(async () => {
    process.on("unhandledRejection", onUnhandled);
    harness = await startEphemeralOnlineServer({
      startCountdownMs: 40,
      fullRoomCountdownMs: 25,
      readyDeadlineMs: 5_000,
      readyGateMs: 40,
      fastMatch: true,
    });
  });

  after(async () => {
    process.off("unhandledRejection", onUnhandled);
    await stopEphemeralOnlineServer(harness);
  });

  it("starts and finishes matches for 100 players across rooms of 3-12 with no leaked rooms or timers", async () => {
    const players: SimulatedPlayer[] = await connectSimPlayers(harness, SOAK_PLAYERS, {
      prefix: "soak",
      behavior: "play",
    });
    assert.equal(players.length, SOAK_PLAYERS);

    const roomIds = [...new Set(players.map((player) => player.roomId))];
    assert.ok(roomIds.length >= 8, `expected several rooms, got ${roomIds.length}`);
    for (const roomId of roomIds) {
      const room = liveOnlineRoom(roomId);
      assert.ok(room.clients.length >= 3 && room.clients.length <= 12, `room ${roomId} size ${room.clients.length}`);
    }

    await waitFor(
      () => roomIds.every((roomId) => liveOnlineRoom(roomId).state.phase !== "lobby"),
      8000,
      "all soak matches started",
    );
    for (const roomId of roomIds) {
      assert.equal(liveOnlineRoom(roomId).locked, true);
    }

    await waitFor(
      () => roomIds.every((roomId) => liveOnlineRoom(roomId).state.phase === "gameover"),
      90_000,
      "all soak matches finished",
    );

    const disposedRooms = roomIds.map((roomId) => liveOnlineRoom(roomId));
    await leaveAll(players);
    const disposeDeadline = Date.now() + 8000;
    while (Date.now() < disposeDeadline && (await onlineRoomListings()).length > 0) {
      await delay(25);
    }
    assert.equal((await onlineRoomListings()).length, 0, "zero leaked online rooms");

    await delay(50);
    for (const room of disposedRooms) {
      assert.deepEqual(room.inspectTimerLeaks(), [], `leaked timers in ${room.roomId}`);
    }
    assert.deepEqual(rejections, []);
  });
});
