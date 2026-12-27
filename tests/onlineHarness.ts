import assert from "node:assert/strict";
import { Server, matchMaker } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { registerGameRooms } from "../src/rooms/registerRooms";
import { ONLINE_ROOM_NAME, OnlineRoom, setOnlineJoinAuthForTests } from "../src/rooms/OnlineRoom";
import { clearOnlineSessionRegistry } from "../src/online/onlineSessionRegistry";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import { resetOnlineAuthForTests } from "../src/online/onlineAuth";
import { resetModerationStoreForTests } from "../src/online/moderationStore";
import { resetReportCooldownForTests } from "../src/online/reportCooldown";
import { resetReportRateLimitForTests } from "../src/online/reportRateLimit";
import { SimulatedPlayer, type SimulatedBehavior } from "../src/sim/simulatedPlayer";

export interface FastOnlineTimers {
  startCountdownMs?: number;
  fullRoomCountdownMs?: number;
  readyDeadlineMs?: number;
  readyGateMs?: number;
  fastMatch?: boolean;
}

export interface EphemeralOnlineServer {
  server: Server;
  port: number;
  url: string;
  rooms: OnlineRoom[];
}

const TIMER_ENV_KEYS = [
  "ONLINE_START_COUNTDOWN_MS",
  "ONLINE_FULL_ROOM_COUNTDOWN_MS",
  "ONLINE_READY_DEADLINE_MS",
  "ONLINE_READY_GATE_AUTO_READY_MS",
  "ONLINE_FAST_MATCH",
] as const;

export function applyFastOnlineTimers(timers: FastOnlineTimers = {}): void {
  process.env.NODE_ENV = "test";
  if (timers.startCountdownMs !== undefined) {
    process.env.ONLINE_START_COUNTDOWN_MS = String(timers.startCountdownMs);
  }
  if (timers.fullRoomCountdownMs !== undefined) {
    process.env.ONLINE_FULL_ROOM_COUNTDOWN_MS = String(timers.fullRoomCountdownMs);
  }
  if (timers.readyDeadlineMs !== undefined) {
    process.env.ONLINE_READY_DEADLINE_MS = String(timers.readyDeadlineMs);
  }
  if (timers.readyGateMs !== undefined) {
    process.env.ONLINE_READY_GATE_AUTO_READY_MS = String(timers.readyGateMs);
  }
  if (timers.fastMatch) process.env.ONLINE_FAST_MATCH = "1";
}

export function clearFastOnlineTimers(): void {
  for (const key of TIMER_ENV_KEYS) delete process.env[key];
}

export async function startEphemeralOnlineServer(
  timers: FastOnlineTimers = {},
): Promise<EphemeralOnlineServer> {
  applyFastOnlineTimers(timers);
  setOnlineJoinAuthForTests(null);
  resetOnlineAuthForTests();
  clearOnlineSessionRegistry();
  resetOnlineIdleCooldownForTests();
  resetModerationStoreForTests();
  resetReportCooldownForTests();
  resetReportRateLimitForTests();

  const server = new Server({
    greet: false,
    gracefullyShutdown: false,
    transport: new WebSocketTransport({ pingInterval: 0 }),
  });
  registerGameRooms(server);
  await server.listen(0);
  const address = server.transport.server?.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  return {
    server,
    port,
    url: `ws://127.0.0.1:${port}`,
    rooms: [],
  };
}

export async function stopEphemeralOnlineServer(harness: EphemeralOnlineServer): Promise<void> {
  await disposeLiveRooms();
  await harness.server.gracefullyShutdown(false);
  clearOnlineSessionRegistry();
  resetOnlineIdleCooldownForTests();
  resetOnlineAuthForTests();
  resetModerationStoreForTests();
  resetReportCooldownForTests();
  resetReportRateLimitForTests();
  setOnlineJoinAuthForTests(null);
  clearFastOnlineTimers();
}

export async function connectSimPlayers(
  harness: EphemeralOnlineServer,
  count: number,
  options: {
    prefix?: string;
    behavior?: SimulatedBehavior;
    startIndex?: number;
  } = {},
): Promise<SimulatedPlayer[]> {
  const players: SimulatedPlayer[] = [];
  const startIndex = options.startIndex ?? 0;
  for (let index = 0; index < count; index++) {
    const n = startIndex + index + 1;
    const player = new SimulatedPlayer({
      url: harness.url,
      userId: `${options.prefix ?? "ci"}-user-${n}`,
      displayName: `P${String(n).padStart(2, "0")}${options.prefix ?? "Ci"}`.slice(0, 16),
      behavior: options.behavior ?? "ready",
      playIndex: n,
      log: () => undefined,
    });
    await player.join();
    players.push(player);
    rememberRoom(harness, player.roomId);
  }
  return players;
}

export function liveOnlineRoom(roomId: string): OnlineRoom {
  const room = matchMaker.getLocalRoomById(roomId) as OnlineRoom | undefined;
  assert.ok(room, `missing online room ${roomId}`);
  return room;
}

export async function leaveAll(players: SimulatedPlayer[]): Promise<void> {
  await Promise.all(players.map((player) => player.leave()));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function onlineRoomListings(): Promise<Array<{ roomId: string }>> {
  return matchMaker.query({ name: ONLINE_ROOM_NAME });
}

export async function disposeLiveRooms(): Promise<void> {
  const listings = await matchMaker.query();
  for (const listing of listings) {
    const room = matchMaker.getLocalRoomById(listing.roomId);
    if (!room) continue;
    clearSeatTimers(room as unknown as Parameters<typeof clearSeatTimers>[0]);
    try {
      await room.disconnect();
    } catch {
      // The room may already be disposing after the last client left.
    }
    clearSeatTimers(room as unknown as Parameters<typeof clearSeatTimers>[0]);
  }
}

function rememberRoom(harness: EphemeralOnlineServer, roomId: string): void {
  const room = matchMaker.getLocalRoomById(roomId) as OnlineRoom | undefined;
  if (room && !harness.rooms.includes(room)) harness.rooms.push(room);
}

function clearSeatTimers(room: {
  _reservedSeatTimeouts?: Record<string, ReturnType<typeof setTimeout>>;
  _reservedSeats?: Record<string, unknown>;
  _autoDisposeTimeout?: ReturnType<typeof setTimeout>;
}): void {
  for (const timeout of Object.values(room._reservedSeatTimeouts ?? {})) {
    clearTimeout(timeout);
  }
  if (room._reservedSeatTimeouts) {
    for (const sessionId of Object.keys(room._reservedSeatTimeouts)) {
      delete room._reservedSeatTimeouts[sessionId];
    }
  }
  if (room._reservedSeats) {
    for (const sessionId of Object.keys(room._reservedSeats)) {
      delete room._reservedSeats[sessionId];
    }
  }
  if (room._autoDisposeTimeout) {
    clearTimeout(room._autoDisposeTimeout);
    room._autoDisposeTimeout = undefined;
  }
}
