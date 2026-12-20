import cors from "cors";
import express from "express";
import { validateDisplayName } from "./online/displayName";
import {
  DisplayNameAdminError,
  adminApiKeyMatches,
  extractBearerToken,
  forceResetDisplayName,
  isUserId,
  readAdminApiKey,
  type DisplayNameAdminDeps,
} from "./online/displayNameAdmin";
import {
  ONLINE_PRESENCE_CACHE_CONTROL,
  type OnlinePresenceResult,
  type OnlinePresenceSnapshot,
} from "./online/onlinePresence";
import type { RoomStatsProvider } from "./roomStats";
import {
  handleCreateBlock,
  handleCreateReport,
  handleDeleteBlock,
  handleListBlocks,
  type ModerationHttpDeps,
} from "./online/moderationHttp";
import { handleDeleteAccount, type AccountHttpDeps } from "./online/accountHttp";
import { renderAccountDeletionHtml, renderPrivacyPolicyHtml } from "./online/publicPages";

export interface HealthStatus {
  status: "ok" | "shutting_down";
  uptimeSeconds: number;
  rooms: number;
  players: number;
  shuttingDown: boolean;
}

export type OnlinePresenceProvider = () =>
  | OnlinePresenceSnapshot
  | OnlinePresenceResult
  | Promise<OnlinePresenceSnapshot | OnlinePresenceResult>;

export interface CreateHttpAppOptions {
  getRoomStats?: RoomStatsProvider;
  getOnlinePresence?: OnlinePresenceProvider;
  isShuttingDown?: () => boolean;
  startedAt?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  displayNameAdmin?: DisplayNameAdminDeps;
  moderation?: ModerationHttpDeps;
  accountDeletion?: AccountHttpDeps;
}

async function emptyRoomStats(): Promise<{ rooms: number; players: number }> {
  return { rooms: 0, players: 0 };
}

async function emptyOnlinePresence(): Promise<OnlinePresenceSnapshot> {
  return {
    onlinePlayers: 0,
    waitingInLobby: 0,
    activeRooms: 0,
    cachedAt: new Date().toISOString(),
  };
}

function isPresenceResult(
  value: OnlinePresenceSnapshot | OnlinePresenceResult,
): value is OnlinePresenceResult {
  return "ok" in value;
}

/**
 * HTTP app shared with the Colyseus websocket server. Game rooms stay on the
 * websocket upgrade and are not mounted here. Authentication is handled by
 * Supabase Auth, not by this process. Public `/privacy` and `/account-deletion`
 * pages are served here for store listings.
 */
export function createHttpApp(options: CreateHttpAppOptions = {}): express.Express {
  const app = express();
  const startedAt = options.startedAt ?? Date.now();
  const now = options.now ?? Date.now;
  const getRoomStats = options.getRoomStats ?? emptyRoomStats;
  const getOnlinePresence = options.getOnlinePresence ?? emptyOnlinePresence;
  const isShuttingDown = options.isShuttingDown ?? (() => false);
  const env = options.env ?? process.env;
  const displayNameAdmin = options.displayNameAdmin ?? { env };
  const moderation = options.moderation ?? { env };
  const accountDeletion = options.accountDeletion ?? { env };

  app.use(cors());
  app.use(express.json());

  app.get("/privacy", (_req, res) => {
    res.status(200).type("html").send(renderPrivacyPolicyHtml(env));
  });

  app.get("/account-deletion", (_req, res) => {
    res.status(200).type("html").send(renderAccountDeletionHtml(env));
  });

  app.delete("/api/account", async (req, res) => {
    await handleDeleteAccount(req, res, accountDeletion);
  });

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

  app.get("/api/online/presence", async (_req, res) => {
    res.setHeader("Cache-Control", ONLINE_PRESENCE_CACHE_CONTROL);
    try {
      const result = await getOnlinePresence();
      if (isPresenceResult(result)) {
        if (!result.ok) {
          res.status(503).json({
            error: "PRESENCE_UNAVAILABLE",
            message: "Online presence is temporarily unavailable",
          });
          return;
        }
        res.status(200).json(result.snapshot);
        return;
      }
      res.status(200).json(result);
    } catch (error) {
      console.error("[online-presence] failed to compute snapshot", error);
      res.status(503).json({
        error: "PRESENCE_UNAVAILABLE",
        message: "Online presence is temporarily unavailable",
      });
    }
  });

  app.post("/api/online/reports", async (req, res) => {
    await handleCreateReport(req, res, moderation);
  });

  app.get("/api/online/blocks", async (req, res) => {
    await handleListBlocks(req, res, moderation);
  });

  app.post("/api/online/blocks", async (req, res) => {
    await handleCreateBlock(req, res, moderation);
  });

  app.delete("/api/online/blocks/:blockedUserId", async (req, res) => {
    await handleDeleteBlock(req, res, moderation);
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

  app.post("/api/admin/display-names/reset", async (req, res) => {
    const expectedKey = readAdminApiKey(env);
    if (!expectedKey) {
      res.status(503).json({
        error: "ADMIN_NOT_CONFIGURED",
        message: "Admin API is not configured",
      });
      return;
    }

    const provided = extractBearerToken(
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    );
    if (!adminApiKeyMatches(provided, expectedKey)) {
      res.status(401).json({
        error: "ADMIN_AUTH_REQUIRED",
        message: "Admin authorization is required",
      });
      return;
    }

    const userId = (req.body as { userId?: unknown } | undefined)?.userId;
    if (!isUserId(userId)) {
      res.status(400).json({
        error: "INVALID_USER_ID",
        message: "A valid user id is required",
      });
      return;
    }

    try {
      const result = await forceResetDisplayName(userId, displayNameAdmin);
      res.status(200).json(result);
    } catch (error) {
      if (error instanceof DisplayNameAdminError) {
        res.status(error.status).json({ error: error.code, message: error.message });
        return;
      }
      res.status(500).json({
        error: "RESET_FAILED",
        message: "Could not reset that display name",
      });
    }
  });

  return app;
}
