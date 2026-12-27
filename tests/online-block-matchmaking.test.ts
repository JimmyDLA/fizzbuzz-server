import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "@colyseus/sdk";
import { matchMaker } from "@colyseus/core";
import { ONLINE_ROOM_NAME } from "../src/rooms/OnlineRoom";
import { signOnlineTestToken } from "../src/online/onlineTestAuth";
import { resolveModerationStore } from "../src/online/moderationStore";
import { toHttpEndpoint } from "../src/sim/parseSimArgs";
import {
  connectSimPlayers,
  delay,
  leaveAll,
  liveOnlineRoom,
  startEphemeralOnlineServer,
  stopEphemeralOnlineServer,
  type EphemeralOnlineServer,
} from "./onlineHarness";
import type { SimulatedPlayer } from "../src/sim/simulatedPlayer";

const PLAYER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAYER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PLAYER_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PLAYER_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function joinOnline(url: string, userId: string, displayName: string) {
  const token = await signOnlineTestToken({ userId, displayName });
  const client = new Client(toHttpEndpoint(url));
  return client.joinOrCreate(ONLINE_ROOM_NAME, { accessToken: token });
}

describe("online matchmaking block avoidance", () => {
  let harness: EphemeralOnlineServer;
  const rooms: Array<{ leave: () => Promise<unknown> }> = [];
  let extras: SimulatedPlayer[] = [];

  before(async () => {
    process.env.NODE_ENV = "test";
    harness = await startEphemeralOnlineServer({
      startCountdownMs: 5_000,
      readyDeadlineMs: 5_000,
    });
  });

  after(async () => {
    await stopEphemeralOnlineServer(harness);
  });

  afterEach(async () => {
    await Promise.all(rooms.splice(0).map((room) => room.leave()));
    await leaveAll(extras);
    extras = [];
    await delay(40);
  });

  it("keeps two mutually blocked players out of the same room when another open room exists", async () => {
    const roomA = await joinOnline(harness.url, PLAYER_A, "AliceBlock");
    rooms.push(roomA);
    const roomC = await joinOnline(harness.url, PLAYER_C, "CaraFill");
    rooms.push(roomC);
    assert.equal(roomA.roomId, roomC.roomId);

    const created = await matchMaker.createRoom(ONLINE_ROOM_NAME, {});
    const tokenD = await signOnlineTestToken({ userId: PLAYER_D, displayName: "DrewAlt" });
    const roomD = await new Client(toHttpEndpoint(harness.url)).joinById(created.roomId, {
      accessToken: tokenD,
    });
    rooms.push(roomD);
    assert.notEqual(roomD.roomId, roomA.roomId);

    const store = resolveModerationStore();
    await store.upsertBlock(PLAYER_A, PLAYER_B);
    await store.upsertBlock(PLAYER_B, PLAYER_A);

    const roomB = await joinOnline(harness.url, PLAYER_B, "BeaBlock");
    rooms.push(roomB);
    assert.notEqual(roomB.roomId, roomA.roomId);
    assert.equal(roomB.roomId, roomD.roomId);

    const occupants = liveOnlineRoom(roomA.roomId).listOnlineUserIds();
    assert.equal(occupants.includes(PLAYER_B), false);
  });

  it("still fills a 3-player online room when nobody has blocks", async () => {
    extras = await connectSimPlayers(harness, 3, { prefix: "noblock", behavior: "idle" });
    const roomIds = new Set(extras.map((player) => player.roomId));
    assert.equal(roomIds.size, 1);
  });
});
