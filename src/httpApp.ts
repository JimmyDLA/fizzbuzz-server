import cors from "cors";
import express from "express";
import { createAuthRouter } from "./auth/routes";
import type { RoomStatsProvider } from "./roomStats";

export interface HealthStatus {
  status: "ok" | "shutting_down";
  uptimeSeconds: number;
  rooms: number;
  players: number;
  shuttingDown: boolean;
}

export interface CreateHttpAppOptions {
  getRoomStats?: RoomStatsProvider;
  isShuttingDown?: () => boolean;
  startedAt?: number;
  now?: () => number;
}

async function emptyRoomStats(): Promise<{ rooms: number; players: number }> {
  return { rooms: 0, players: 0 };
}

/**
 * HTTP app shared with the Colyseus websocket server. Auth routes are ordinary
 * Express handlers; game rooms stay on the websocket upgrade and are not mounted here.
 */
export function createHttpApp(options: CreateHttpAppOptions = {}): express.Express {
  const app = express();
  const startedAt = options.startedAt ?? Date.now();
  const now = options.now ?? Date.now;
  const getRoomStats = options.getRoomStats ?? emptyRoomStats;
  const isShuttingDown = options.isShuttingDown ?? (() => false);

  app.use(cors());
  app.use(express.json());

  app.get("/health", async (_req, res) => {
    const shuttingDown = isShuttingDown();
    const stats = await getRoomStats();
    const body: HealthStatus = {
      status: shuttingDown ? "shutting_down" : "ok",
      uptimeSeconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
      rooms: stats.rooms,
      players: stats.players,
      shuttingDown,
    };
    res.status(shuttingDown ? 503 : 200).json(body);
  });

  app.use("/auth", createAuthRouter());
  return app;
}
