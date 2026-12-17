import { randomBytes } from "node:crypto";

export interface AuthLogger {
  warn(message: string): void;
  error(message: string): void;
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS (typical port 465). Otherwise the client uses STARTTLS when offered. */
  secure: boolean;
  user: string | null;
  pass: string | null;
  from: string | null;
}

export interface AuthConfig {
  tokenSecret: string;
  dataFile: string | null;
  googleClientIds: string[];
  appleClientIds: string[];
  resetUrlBase: string;
  emailFrom: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
  smtp: SmtpConfig | null;
}

export const PRODUCTION_SECRET_WARNING =
  "[auth] AUTH_TOKEN_SECRET is not set. Using an ephemeral secret. Set AUTH_TOKEN_SECRET in production so sessions survive restarts.";

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function emptyToNull(value: string | undefined): string | null {
  const text = trimmed(value);
  return text.length > 0 ? text : null;
}

export function splitCsv(value: string | undefined): string[] {
  return trimmed(value)
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function isTruthy(value: string | undefined): boolean {
  const text = trimmed(value).toLowerCase();
  return text === "1" || text === "true" || text === "yes";
}

function parsePort(value: string | undefined, fallback: number): number {
  const text = trimmed(value);
  if (!text) return fallback;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fallback;
  return port;
}

/**
 * Production without AUTH_TOKEN_SECRET gets a process-local random secret and a warning.
 * Dev and test get the same ephemeral fallback with no warning.
 */
export function resolveTokenSecret(env: NodeJS.ProcessEnv, warn: (message: string) => void): string {
  const fromEnv = trimmed(env.AUTH_TOKEN_SECRET);
  if (fromEnv) return fromEnv;
  if (env.NODE_ENV === "production") warn(PRODUCTION_SECRET_WARNING);
  return randomSecret();
}

function randomSecret(): string {
  return randomBytes(32).toString("hex");
}

export function loadAuthConfig(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = console.warn,
): AuthConfig {
  const secure = isTruthy(env.SMTP_SECURE);
  const smtpHost = emptyToNull(env.SMTP_HOST);
  const emailFrom = emptyToNull(env.AUTH_EMAIL_FROM);
  return {
    tokenSecret: resolveTokenSecret(env, warn),
    dataFile: emptyToNull(env.AUTH_DATA_FILE),
    googleClientIds: splitCsv(env.GOOGLE_CLIENT_IDS),
    appleClientIds: splitCsv(env.APPLE_CLIENT_IDS),
    resetUrlBase: trimmed(env.AUTH_RESET_URL_BASE),
    emailFrom,
    webhookUrl: emptyToNull(env.AUTH_EMAIL_WEBHOOK_URL),
    webhookSecret: emptyToNull(env.AUTH_EMAIL_WEBHOOK_SECRET),
    smtp: smtpHost
      ? {
          host: smtpHost,
          port: parsePort(env.SMTP_PORT, secure ? 465 : 587),
          secure,
          user: emptyToNull(env.SMTP_USER),
          pass: emptyToNull(env.SMTP_PASS),
          from: emptyToNull(env.SMTP_FROM) ?? emailFrom,
        }
      : null,
  };
}
