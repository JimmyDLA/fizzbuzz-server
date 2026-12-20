import type { Request, Response } from "express";
import { isUserId } from "./displayNameAdmin";
import { httpAuthFailure, verifyOnlineHttpRequest, type OnlineHttpAuthDeps } from "./onlineHttpAuth";
import {
  REPORT_COOLDOWN_DISTINCT_REPORTERS,
  REPORT_COOLDOWN_LOOKBACK_MS,
  applyReportCooldown,
} from "./reportCooldown";
import {
  REPORT_RATE_LIMITED_CODE,
  REPORT_RATE_LIMITED_MESSAGE,
  tryConsumeReportRateLimit,
} from "./reportRateLimit";
import {
  ModerationStoreError,
  isReportReason,
  normalizeReportNote,
  requireUserUuid,
  resolveModerationStore,
  type ModerationStore,
  type ModerationStoreDeps,
} from "./moderationStore";
import { getRegisteredSession } from "./onlineSessionRegistry";
import { logOnlineEvent } from "./onlineLogger";

export interface ModerationHttpDeps extends ModerationStoreDeps, OnlineHttpAuthDeps {
  now?: () => number;
}

export async function handleCreateReport(
  req: Request,
  res: Response,
  deps: ModerationHttpDeps = {},
): Promise<void> {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;

  const body = (req.body ?? {}) as {
    reportedUserId?: unknown;
    matchId?: unknown;
    reason?: unknown;
    note?: unknown;
    reporterId?: unknown;
    userId?: unknown;
    roomId?: unknown;
  };

  let reportedUserId: string;
  try {
    reportedUserId = requireUserUuid(
      body.reportedUserId,
      "INVALID_REPORTED_USER_ID",
      "reportedUserId must be a valid user id",
    );
  } catch (error) {
    writeStoreError(res, error);
    return;
  }

  if (reportedUserId === auth.userId) {
    res.status(400).json({ error: "SELF_REPORT", message: "You cannot report yourself" });
    return;
  }

  if (!isReportReason(body.reason)) {
    res.status(400).json({
      error: "INVALID_REASON",
      message: "reason must be offensive_name, cheating, harassment, or other",
    });
    return;
  }

  let matchId: string | null = null;
  if (body.matchId != null && body.matchId !== "") {
    if (!isUserId(body.matchId)) {
      res.status(400).json({ error: "INVALID_MATCH_ID", message: "matchId must be a valid id" });
      return;
    }
    matchId = body.matchId.trim();
  }

  let note: string | null;
  try {
    note = normalizeReportNote(body.note);
  } catch (error) {
    writeStoreError(res, error);
    return;
  }

  const env = deps.env ?? process.env;
  const rate = tryConsumeReportRateLimit(auth.userId, env, deps.now?.() ?? Date.now());
  if (!rate.allowed) {
    res.status(429).json({
      error: REPORT_RATE_LIMITED_CODE,
      message: REPORT_RATE_LIMITED_MESSAGE,
      retryAfterSec: rate.retryAfterSec,
    });
    return;
  }

  try {
    const store = resolveModerationStore(deps);
    const createdAt = new Date(deps.now?.() ?? Date.now()).toISOString();
    await store.insertReport({
      reporterId: auth.userId,
      reportedUserId,
      matchId,
      reason: body.reason,
      note,
      createdAt,
    });
    await maybeApplyReportCooldown(store, reportedUserId, deps.now?.() ?? Date.now());
    logOnlineEvent({
      event: "report_sent",
      roomId: reportRoomId(auth.userId, body.roomId),
      userId: auth.userId,
      matchId,
      reason: body.reason,
    });
    res.status(201).json({
      reportedUserId,
      reason: body.reason,
      matchId,
    });
  } catch (error) {
    writeStoreError(res, error);
  }
}

export async function handleListBlocks(
  req: Request,
  res: Response,
  deps: ModerationHttpDeps = {},
): Promise<void> {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;
  try {
    const blockedUserIds = await resolveModerationStore(deps).listBlockedUserIds(auth.userId);
    res.status(200).json({ blockedUserIds });
  } catch (error) {
    writeStoreError(res, error);
  }
}

export async function handleCreateBlock(
  req: Request,
  res: Response,
  deps: ModerationHttpDeps = {},
): Promise<void> {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;

  const body = (req.body ?? {}) as { blockedUserId?: unknown };
  let blockedUserId: string;
  try {
    blockedUserId = requireUserUuid(
      body.blockedUserId,
      "INVALID_BLOCKED_USER_ID",
      "blockedUserId must be a valid user id",
    );
  } catch (error) {
    writeStoreError(res, error);
    return;
  }

  if (blockedUserId === auth.userId) {
    res.status(400).json({ error: "SELF_BLOCK", message: "You cannot block yourself" });
    return;
  }

  try {
    await resolveModerationStore(deps).upsertBlock(auth.userId, blockedUserId);
    res.status(200).json({ blockedUserId });
  } catch (error) {
    writeStoreError(res, error);
  }
}

export async function handleDeleteBlock(
  req: Request,
  res: Response,
  deps: ModerationHttpDeps = {},
): Promise<void> {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;

  let blockedUserId: string;
  try {
    blockedUserId = requireUserUuid(
      req.params.blockedUserId,
      "INVALID_BLOCKED_USER_ID",
      "blockedUserId must be a valid user id",
    );
  } catch (error) {
    writeStoreError(res, error);
    return;
  }

  try {
    await resolveModerationStore(deps).deleteBlock(auth.userId, blockedUserId);
    res.status(200).json({ unblockedUserId: blockedUserId });
  } catch (error) {
    writeStoreError(res, error);
  }
}

async function authenticate(
  req: Request,
  res: Response,
  deps: ModerationHttpDeps,
): Promise<{ userId: string } | null> {
  try {
    return await verifyOnlineHttpRequest(req, deps);
  } catch (error) {
    const failure = httpAuthFailure(error);
    res.status(failure.status).json(failure.body);
    return null;
  }
}

async function maybeApplyReportCooldown(
  store: ModerationStore,
  reportedUserId: string,
  nowMs: number,
): Promise<void> {
  const sinceIso = new Date(nowMs - REPORT_COOLDOWN_LOOKBACK_MS).toISOString();
  const recent = await store.listReportsForUserSince(reportedUserId, sinceIso);
  const reporters = new Set(recent.map((row) => row.reporterId).filter(Boolean));
  if (reporters.size >= REPORT_COOLDOWN_DISTINCT_REPORTERS) {
    applyReportCooldown(reportedUserId, nowMs);
  }
}

function reportRoomId(userId: string, bodyRoomId: unknown): string | null {
  const sessionRoomId = getRegisteredSession(userId)?.roomId?.trim();
  if (sessionRoomId) return sessionRoomId;
  if (typeof bodyRoomId !== "string") return null;
  const trimmed = bodyRoomId.trim();
  return trimmed || null;
}

function writeStoreError(res: Response, error: unknown): void {
  if (error instanceof ModerationStoreError) {
    res.status(error.status).json({ error: error.code, message: error.message });
    return;
  }
  res.status(503).json({
    error: "MODERATION_UNAVAILABLE",
    message: "Moderation storage is temporarily unavailable",
  });
}
