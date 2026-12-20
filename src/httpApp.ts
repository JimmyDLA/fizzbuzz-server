import cors from "cors";
import express from "express";
import { validateDisplayName } from "./online/displayName";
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
 * HTTP app shared with the Colyseus websocket server. Game rooms stay on the
 * websocket upgrade and are not mounted here. Authentication is handled by
 * Supabase Auth, not by this process.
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

  app.post("/api/display-name/validate", async (req, res) => {
    const body = req.body as { displayName?: unknown; existingRoomNames?: unknown } | undefined;
    const existingRoomNames = Array.isArray(body?.existingRoomNames)
      ? body.existingRoomNames.filter((entry): entry is string => typeof entry === "string")
      : undefined;

    if (body?.existingRoomNames !== undefined && !Array.isArray(body.existingRoomNames)) {
      res.status(400).json({
        valid: false,
        message: "existingRoomNames must be an array of strings",
      });
      return;
    }

    const result = await validateDisplayName(body?.displayName, { existingRoomNames });
    if (result.valid) {
      res.status(200).json({ valid: true, normalizedName: result.normalizedName });
      return;
    }
    res.status(200).json({
      valid: false,
      normalizedName: result.normalizedName,
      code: result.code,
      message: result.message,
    });
  });

  return app;
}
