import { Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { createServer } from "http";
import { registerGameRooms } from "./rooms/registerRooms";
import { installLobbyFullRoomError } from "./rooms/lobbyErrors";
import { createHttpApp } from "./httpApp";
import { loadEnv } from "./loadEnv";
import { applyRuntimeEnv } from "./runtimeEnv";
import { createOnlinePresenceCache } from "./online/onlinePresence";
import { listLocalRooms, queryLiveRoomStats } from "./roomStats";
import { createShutdownController, registerShutdownSignals } from "./shutdown";

// Load `.env` before any other process.env read. Existing variables win, and a
// missing file is ignored. Tests never import this entrypoint, so npm test does
// not pick up a local `.env`.
loadEnv();

const runtime = applyRuntimeEnv(process.env);

installLobbyFullRoomError();

const shutdown = createShutdownController();
const onlinePresence = createOnlinePresenceCache();
const app = createHttpApp({
  getRoomStats: queryLiveRoomStats,
  getOnlinePresence: () => onlinePresence.get(),
  isShuttingDown: () => shutdown.isShuttingDown(),
});
const server = createServer(app);

const gameServer = new Server({
  transport: new WebSocketTransport({
    server,
    pingInterval: 5000, // 5 seconds
    pingMaxRetries: 18, // 5s * 18 = 90 seconds before dropping unresponsive client
  }),
  // Own SIGTERM/SIGINT so players get a warning and a grace window first.
  gracefullyShutdown: false,
});

registerGameRooms(gameServer);

gameServer.listen(runtime.port).then(() => {
  console.log(`[GameServer] Listening on Port: ${runtime.port}`);
});

registerShutdownSignals({
  controller: shutdown,
  graceMs: runtime.shutdownGraceMs,
  listRooms: listLocalRooms,
  shutdown: () => gameServer.gracefullyShutdown(false),
  exit: (code) => process.exit(code),
});
