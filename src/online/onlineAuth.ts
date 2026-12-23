import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { isDisplayNameAllowed } from "./displayNameFilter";
import {
  ONLINE_TEST_TOKEN_ISSUER,
  isOnlineTestAuthEnabled,
  isOnlineTestToken,
  resolveOnlineTestAuthSecret,
} from "./onlineTestAuth";

/** User-facing copy for missing, expired, or otherwise unusable online credentials. */
export const ONLINE_AUTH_SIGN_IN_MESSAGE = "Please sign in again";

/** Shown when a saved profile name fails the current blocklist on join. */
export const DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE =
  "That display name isn't allowed. Please pick a new display name.";

export const OnlineAuthErrorCode = {
  AUTH_REQUIRED: "AUTH_REQUIRED",
  AUTH_EXPIRED: "AUTH_EXPIRED",
  AUTH_INVALID: "AUTH_INVALID",
  USER_BANNED: "USER_BANNED",
  REQUEUE_COOLDOWN: "REQUEUE_COOLDOWN",
  REPORT_COOLDOWN: "REPORT_COOLDOWN",
  DISPLAY_NAME_NOT_ALLOWED: "DISPLAY_NAME_NOT_ALLOWED",
} as const;

export type OnlineAuthErrorCode = (typeof OnlineAuthErrorCode)[keyof typeof OnlineAuthErrorCode];

export class OnlineAuthError extends Error {
  readonly code: OnlineAuthErrorCode;
  readonly status: number;
  readonly remainingMs?: number;
  readonly cooldownUntil?: number;
  readonly retryAfterSec?: number;

  constructor(
    code: OnlineAuthErrorCode,
    message: string,
    status = defaultAuthStatus(code),
    extras?: { remainingMs?: number; cooldownUntil?: number; retryAfterSec?: number },
  ) {
    super(message);
    this.name = "OnlineAuthError";
    this.code = code;
    this.status = status;
    this.remainingMs = extras?.remainingMs;
    this.cooldownUntil = extras?.cooldownUntil;
    this.retryAfterSec = extras?.retryAfterSec;
  }
}

function defaultAuthStatus(code: OnlineAuthErrorCode): number {
  if (code === "USER_BANNED" || code === "DISPLAY_NAME_NOT_ALLOWED") return 403;
  if (code === "REQUEUE_COOLDOWN" || code === "REPORT_COOLDOWN") return 429;
  return 401;
}

/** Verified identity returned to online-room `onAuth`. Stored on `client.auth`. */
export interface OnlineJoinAuth {
  userId: string;
  displayName: string;
}

export interface OnlineProfile {
  userId: string;
  displayName: string;
}

export interface ActiveBan {
  reason: string;
  expiresAt: string | null;
}

export type HeaderSource =
  | Headers
  | {
      get?(name: string): string | null;
      authorization?: string | string[];
      Authorization?: string | string[];
      [key: string]: unknown;
    };

/**
 * Join-time credentials. Online rooms pass Colyseus `onAuth` options and context.
 * Client-supplied `options.name` / `options.userId` are ignored.
 */
export interface OnlineJoinAuthRequest {
  token?: string;
  headers?: HeaderSource;
  context?: {
    token?: string;
    headers?: HeaderSource;
  };
  request?: {
    headers?: HeaderSource;
  };
  options?: {
    accessToken?: unknown;
    token?: unknown;
    name?: unknown;
    userId?: unknown;
    [key: string]: unknown;
  };
}

export interface OnlineAuthDeps {
  env?: NodeJS.ProcessEnv;
  jwks?: JWTVerifyGetKey;
  fetchImpl?: typeof fetch;
  now?: () => number;
  banCacheTtlMs?: number;
  loadProfile?: (userId: string) => Promise<OnlineProfile | null>;
  loadActiveBan?: (userId: string, now: Date) => Promise<ActiveBan | null>;
}

export const DEFAULT_BAN_CACHE_TTL_MS = 30_000;
export const SUPABASE_AUTH_AUDIENCE = "authenticated";

interface BanCacheEntry {
  expiresAtMs: number;
  ban: ActiveBan | null;
}

interface SupabaseAccessClaims extends JWTPayload {
  role?: unknown;
  is_anonymous?: unknown;
}

const banCache = new Map<string, BanCacheEntry>();
let banCacheTtlMs = DEFAULT_BAN_CACHE_TTL_MS;
let remoteJwks: { url: string; getKey: JWTVerifyGetKey } | null = null;

export function clearOnlineBanCache(): void {
  banCache.clear();
}

export function setOnlineBanCacheTtlMs(ttlMs: number): void {
  banCacheTtlMs = ttlMs;
}

export function resetOnlineAuthForTests(): void {
  clearOnlineBanCache();
  banCacheTtlMs = DEFAULT_BAN_CACHE_TTL_MS;
  remoteJwks = null;
}

export function extractOnlineAccessToken(request: OnlineJoinAuthRequest): string | undefined {
  return (
    readNonEmptyString(request.context?.token) ??
    readNonEmptyString(request.token) ??
    readBearerToken(request.context?.headers) ??
    readBearerToken(request.headers) ??
    readBearerToken(request.request?.headers) ??
    readNonEmptyString(request.options?.accessToken) ??
    readNonEmptyString(request.options?.token)
  );
}

/**
 * Verify a Supabase access token and return the signed-in user id.
 * Used by account deletion so a missing profile, blocked display name, or
 * active ban cannot trap the player in the account. Never trusts a
 * client-supplied user id. Guest / anonymous tokens are rejected.
 */
export async function verifyOnlineJwtUserId(
  request: OnlineJoinAuthRequest,
  deps: OnlineAuthDeps = {},
): Promise<string> {
  const token = extractOnlineAccessToken(request);
  if (!token) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_REQUIRED, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  const env = deps.env ?? process.env;

  if (isOnlineTestToken(token)) {
    if (!isOnlineTestAuthEnabled(env)) {
      throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
    }
    const auth = await verifyOnlineTestJoinAuth(token, env);
    return auth.userId;
  }

  const claims = await verifySupabaseAccessToken(token, env, deps);
  const userId = readNonEmptyString(claims.sub);
  if (!userId) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }
  if (isAnonymousGuest(claims)) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }
  return userId;
}

/**
 * Verify a Supabase access token for an online-room join and load the
 * server-side profile. Never trusts client-supplied name or user id.
 */
export async function verifyOnlineJoinAuth(
  request: OnlineJoinAuthRequest,
  deps: OnlineAuthDeps = {},
): Promise<OnlineJoinAuth> {
  const token = extractOnlineAccessToken(request);
  if (!token) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_REQUIRED, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  const env = deps.env ?? process.env;
  const nowMs = deps.now?.() ?? Date.now();

  // Test-signed tokens are a harness/sim path. They never authenticate a
  // production, development, or unset NODE_ENV process.
  if (isOnlineTestToken(token)) {
    if (!isOnlineTestAuthEnabled(env)) {
      throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
    }
    const auth = await verifyOnlineTestJoinAuth(token, env);
    await rejectIfBanned(auth.userId, env, deps, nowMs);
    return auth;
  }

  const claims = await verifySupabaseAccessToken(token, env, deps);
  const userId = readNonEmptyString(claims.sub);
  if (!userId) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }
  if (isAnonymousGuest(claims)) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  const profile = await loadVerifiedProfile(userId, env, deps);
  if (!profile?.displayName) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  await rejectIfBanned(userId, env, deps, nowMs);

  if (!isDisplayNameAllowed(profile.displayName)) {
    throw new OnlineAuthError(
      OnlineAuthErrorCode.DISPLAY_NAME_NOT_ALLOWED,
      DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
      403,
    );
  }

  return { userId: profile.userId, displayName: profile.displayName };
}

export function formatBanMessage(ban: ActiveBan): string {
  const reason = ban.reason.trim();
  if (ban.expiresAt) {
    return reason
      ? `You are banned until ${ban.expiresAt}. Reason: ${reason}`
      : `You are banned until ${ban.expiresAt}.`;
  }
  return reason ? `You are banned. Reason: ${reason}` : "You are banned.";
}

export function resolveSupabaseIssuer(env: NodeJS.ProcessEnv = process.env): string {
  return `${requireSupabaseUrl(env)}/auth/v1`;
}

export function resolveSupabaseJwksUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SUPABASE_JWKS_URL?.trim();
  if (configured) return configured;
  return `${resolveSupabaseIssuer(env)}/.well-known/jwks.json`;
}

async function verifyOnlineTestJoinAuth(
  token: string,
  env: NodeJS.ProcessEnv,
): Promise<OnlineJoinAuth> {
  if (!isOnlineTestAuthEnabled(env)) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  let payload: JWTPayload & { displayName?: unknown; name?: unknown; role?: unknown; is_anonymous?: unknown };
  try {
    const secret = new TextEncoder().encode(resolveOnlineTestAuthSecret(env));
    const verified = await jwtVerify(token, secret, {
      issuer: ONLINE_TEST_TOKEN_ISSUER,
      audience: SUPABASE_AUTH_AUDIENCE,
    });
    payload = verified.payload;
  } catch (error) {
    throw mapJoseError(error);
  }

  if (payload.is_anonymous === true || payload.role === "anon") {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }

  const userId = readNonEmptyString(payload.sub);
  const displayName = readNonEmptyString(payload.displayName) ?? readNonEmptyString(payload.name);
  if (!userId || !displayName) {
    throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }
  if (!isDisplayNameAllowed(displayName)) {
    throw new OnlineAuthError(
      OnlineAuthErrorCode.DISPLAY_NAME_NOT_ALLOWED,
      DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
      403,
    );
  }
  return { userId, displayName };
}

async function verifySupabaseAccessToken(
  token: string,
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
): Promise<SupabaseAccessClaims> {
  try {
    const { payload } = await jwtVerify(token, resolveJwks(env, deps), {
      issuer: resolveSupabaseIssuer(env),
      audience: SUPABASE_AUTH_AUDIENCE,
    });
    return payload as SupabaseAccessClaims;
  } catch (error) {
    throw mapJoseError(error);
  }
}

function resolveJwks(env: NodeJS.ProcessEnv, deps: OnlineAuthDeps): JWTVerifyGetKey {
  if (deps.jwks) return deps.jwks;
  const url = resolveSupabaseJwksUrl(env);
  if (!remoteJwks || remoteJwks.url !== url) {
    remoteJwks = { url, getKey: createRemoteJWKSet(new URL(url)) };
  }
  return remoteJwks.getKey;
}

function mapJoseError(error: unknown): OnlineAuthError {
  if (error instanceof OnlineAuthError) return error;
  if (error instanceof joseErrors.JWTExpired) {
    return new OnlineAuthError(OnlineAuthErrorCode.AUTH_EXPIRED, ONLINE_AUTH_SIGN_IN_MESSAGE);
  }
  return new OnlineAuthError(OnlineAuthErrorCode.AUTH_INVALID, ONLINE_AUTH_SIGN_IN_MESSAGE);
}

function isAnonymousGuest(claims: SupabaseAccessClaims): boolean {
  if (claims.is_anonymous === true) return true;
  if (claims.role === "anon") return true;
  return false;
}

async function loadVerifiedProfile(
  userId: string,
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
): Promise<OnlineProfile | null> {
  if (deps.loadProfile) return deps.loadProfile(userId);
  const rows = await supabaseRestGet<Array<{ user_id?: unknown; display_name?: unknown }>>(
    env,
    deps,
    `profiles?select=user_id,display_name&user_id=eq.${encodeURIComponent(userId)}`,
  );
  const row = rows[0];
  const profileUserId = readNonEmptyString(row?.user_id);
  const displayName = readNonEmptyString(row?.display_name);
  if (!profileUserId || !displayName) return null;
  return { userId: profileUserId, displayName };
}

async function rejectIfBanned(
  userId: string,
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
  nowMs: number,
): Promise<void> {
  if (!deps.loadActiveBan && !canLookupBansFromRest(env)) return;
  const ban = await lookupActiveBan(userId, env, deps, nowMs);
  if (ban) {
    throw new OnlineAuthError(OnlineAuthErrorCode.USER_BANNED, formatBanMessage(ban), 403);
  }
}

function canLookupBansFromRest(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

async function lookupActiveBan(
  userId: string,
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
  nowMs: number,
): Promise<ActiveBan | null> {
  const ttlMs = deps.banCacheTtlMs ?? banCacheTtlMs;
  const cached = banCache.get(userId);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.ban;
  }

  const ban = deps.loadActiveBan
    ? await deps.loadActiveBan(userId, new Date(nowMs))
    : await fetchActiveBanFromRest(userId, env, deps, new Date(nowMs));

  banCache.set(userId, { ban, expiresAtMs: nowMs + ttlMs });
  return ban;
}

async function fetchActiveBanFromRest(
  userId: string,
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
  now: Date,
): Promise<ActiveBan | null> {
  const nowIso = encodeURIComponent(now.toISOString());
  const rows = await supabaseRestGet<Array<{ reason?: unknown; expires_at?: unknown; revoked_at?: unknown }>>(
    env,
    deps,
    `bans?select=reason,expires_at,revoked_at&user_id=eq.${encodeURIComponent(userId)}&revoked_at=is.null&or=(expires_at.is.null,expires_at.gt.${nowIso})`,
  );

  const active = rows.filter((row) => row.revoked_at == null);
  if (active.length === 0) return null;

  const permanent = active.find((row) => row.expires_at == null);
  const chosen = permanent ?? active.reduce((latest, row) => {
    const latestExpiry = typeof latest.expires_at === "string" ? latest.expires_at : "";
    const rowExpiry = typeof row.expires_at === "string" ? row.expires_at : "";
    return rowExpiry > latestExpiry ? row : latest;
  });

  return {
    reason: typeof chosen.reason === "string" ? chosen.reason : "",
    expiresAt: typeof chosen.expires_at === "string" ? chosen.expires_at : null,
  };
}

async function supabaseRestGet<T>(
  env: NodeJS.ProcessEnv,
  deps: OnlineAuthDeps,
  pathAndQuery: string,
): Promise<T> {
  const baseUrl = requireSupabaseUrl(env);
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceRoleKey) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is required for online auth");
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(`${baseUrl}/rest/v1/${pathAndQuery}`, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Supabase REST ${pathAndQuery.split("?")[0]} failed with ${response.status}`);
  }
  return (await response.json()) as T;
}

function requireSupabaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  if (!url) {
    throw new Error("SUPABASE_URL is required for online auth");
  }
  return url;
}

function readBearerToken(headers: HeaderSource | undefined): string | undefined {
  const raw = readHeader(headers, "authorization");
  if (!raw) return undefined;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return readNonEmptyString(match?.[1]);
}

function readHeader(headers: HeaderSource | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    return readNonEmptyString(headers.get(name) ?? headers.get(name.toLowerCase()));
  }
  const record = headers as Record<string, unknown>;
  const value = record[name] ?? record[name.toLowerCase()] ?? record.Authorization;
  if (Array.isArray(value)) return readNonEmptyString(value[0]);
  return readNonEmptyString(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
