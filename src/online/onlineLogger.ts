/**
 * Single-line JSON logs for online-mode lifecycle events.
 * Fields are whitelisted so emails, tokens, IPs, display names, and report
 * notes cannot leak into log output.
 */

export const ONLINE_LOG_EVENTS = [
  "join",
  "leave",
  "kick",
  "start",
  "end",
  "report_sent",
] as const;

export type OnlineLogEvent = (typeof ONLINE_LOG_EVENTS)[number];

export const ONLINE_LEAVE_REASONS = [
  "voluntary",
  "disconnect",
  "timeout",
  "kicked",
] as const;

export type OnlineLeaveReason = (typeof ONLINE_LEAVE_REASONS)[number];

export const ONLINE_KICK_REASONS = [
  "idle",
  "afk",
  "account_deleted",
  "session_replaced",
] as const;

export type OnlineKickReason = (typeof ONLINE_KICK_REASONS)[number];

export const ONLINE_MATCH_OUTCOMES = ["completed", "endedEarly"] as const;
export type OnlineMatchOutcome = (typeof ONLINE_MATCH_OUTCOMES)[number];

/** Keys that may appear on a structured online log line. */
export const ONLINE_LOG_ALLOWED_KEYS = [
  "ts",
  "event",
  "roomId",
  "userId",
  "reason",
  "lobbySize",
  "waitMs",
  "outcome",
  "endedEarly",
  "matchId",
  "roundsPlayed",
  "playerCount",
] as const;

export type OnlineLogAllowedKey = (typeof ONLINE_LOG_ALLOWED_KEYS)[number];

const ALLOWED_KEY_SET = new Set<string>(ONLINE_LOG_ALLOWED_KEYS);
const EVENT_SET = new Set<string>(ONLINE_LOG_EVENTS);
const OUTCOME_SET = new Set<string>(ONLINE_MATCH_OUTCOMES);

const PII_KEY_PATTERN =
  /email|e-mail|password|passwd|token|jwt|authorization|secret|cookie|ipaddr|ip_address|displayname|display_name|note|details|phone|address/i;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export interface OnlineLogInput {
  event: OnlineLogEvent;
  roomId?: string | null;
  userId?: string | null;
  reason?: string | null;
  lobbySize?: number | null;
  waitMs?: number | null;
  outcome?: OnlineMatchOutcome | null;
  endedEarly?: boolean | null;
  matchId?: string | null;
  roundsPlayed?: number | null;
  playerCount?: number | null;
  ts?: string;
  [extra: string]: unknown;
}

export interface OnlineLogLine {
  ts: string;
  event: OnlineLogEvent;
  roomId: string | null;
  userId: string | null;
  reason?: string;
  lobbySize?: number;
  waitMs?: number;
  outcome?: OnlineMatchOutcome;
  endedEarly?: boolean;
  matchId?: string;
  roundsPlayed?: number;
  playerCount?: number;
}

export type OnlineLogSink = (line: string) => void;

let logSink: OnlineLogSink = (line) => {
  console.log(line);
};

let nowMs: () => number = () => Date.now();

/** Test hook. Pass null to restore `console.log`. */
export function setOnlineLogSinkForTests(sink: OnlineLogSink | null): void {
  logSink = sink ?? ((line) => {
    console.log(line);
  });
}

/** Test hook. Pass null to restore `Date.now`. */
export function setOnlineLogNowForTests(now: (() => number) | null): void {
  nowMs = now ?? (() => Date.now());
}

export function resetOnlineLoggerForTests(): void {
  setOnlineLogSinkForTests(null);
  setOnlineLogNowForTests(null);
}

export function isOnlineLogEvent(value: unknown): value is OnlineLogEvent {
  return typeof value === "string" && EVENT_SET.has(value);
}

/**
 * Build a sanitized log object. Unknown keys and PII-shaped values are dropped.
 * `ts`, `event`, `roomId`, and `userId` are always present.
 */
export function buildOnlineLogLine(input: OnlineLogInput): OnlineLogLine | null {
  if (!isOnlineLogEvent(input.event)) return null;

  const line: OnlineLogLine = {
    ts: sanitizeTimestamp(input.ts) ?? new Date(nowMs()).toISOString(),
    event: input.event,
    roomId: sanitizeId(input.roomId),
    userId: sanitizeId(input.userId),
  };

  const reason = sanitizeReason(input.reason);
  if (reason) line.reason = reason;

  const lobbySize = sanitizeNonNegativeInt(input.lobbySize);
  if (lobbySize !== undefined) line.lobbySize = lobbySize;

  const waitMs = sanitizeNonNegativeInt(input.waitMs);
  if (waitMs !== undefined) line.waitMs = waitMs;

  if (typeof input.outcome === "string" && OUTCOME_SET.has(input.outcome)) {
    line.outcome = input.outcome;
  }

  if (typeof input.endedEarly === "boolean") {
    line.endedEarly = input.endedEarly;
  }

  const matchId = sanitizeId(input.matchId);
  if (matchId) line.matchId = matchId;

  const roundsPlayed = sanitizeNonNegativeInt(input.roundsPlayed);
  if (roundsPlayed !== undefined) line.roundsPlayed = roundsPlayed;

  const playerCount = sanitizeNonNegativeInt(input.playerCount);
  if (playerCount !== undefined) line.playerCount = playerCount;

  return line;
}

/** Serialize a sanitized line. Returns null when the event is not allowed. */
export function formatOnlineLogLine(input: OnlineLogInput): string | null {
  const line = buildOnlineLogLine(input);
  if (!line) return null;
  return JSON.stringify(pickAllowedKeys(line));
}

/** Emit one structured online lifecycle log line. */
export function logOnlineEvent(input: OnlineLogInput): OnlineLogLine | null {
  const formatted = formatOnlineLogLine(input);
  if (!formatted) return null;
  logSink(formatted);
  return JSON.parse(formatted) as OnlineLogLine;
}

export function onlineLogContainsPii(serialized: string): boolean {
  if (EMAIL_PATTERN.test(serialized) || serialized.includes("@")) {
    const parsed = safeParse(serialized);
    if (parsed && Object.values(parsed).some((value) => typeof value === "string" && looksLikePii(value))) {
      return true;
    }
  }
  const parsed = safeParse(serialized);
  if (!parsed) return true;
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEY_SET.has(key) || PII_KEY_PATTERN.test(key)) return true;
    const value = parsed[key];
    if (typeof value === "string" && looksLikePii(value)) return true;
  }
  return false;
}

function pickAllowedKeys(line: OnlineLogLine): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of ONLINE_LOG_ALLOWED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(line, key)) {
      output[key] = line[key];
    }
  }
  return output;
}

function sanitizeTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function sanitizeId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (looksLikePii(trimmed)) return null;
  if (!SAFE_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function sanitizeReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (looksLikePii(trimmed)) return undefined;
  if (!SAFE_REASON_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (rounded < 0) return undefined;
  return rounded;
}

function looksLikePii(value: string): boolean {
  if (EMAIL_PATTERN.test(value)) return true;
  if (JWT_PATTERN.test(value)) return true;
  if (IPV4_PATTERN.test(value)) return true;
  if (value.includes("@")) return true;
  if (/bearer\s+/i.test(value)) return true;
  return false;
}

function safeParse(serialized: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(serialized) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
