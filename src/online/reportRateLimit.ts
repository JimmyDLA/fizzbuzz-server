import { SlidingWindowCounter } from "../security/slidingWindow";

export const REPORT_RATE_LIMITED_CODE = "REPORT_RATE_LIMITED";
export const REPORT_RATE_LIMITED_MESSAGE = "Too many reports. Try again later.";

export const DEFAULT_REPORT_RATE_SHORT_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_REPORT_RATE_SHORT_MAX = 5;
export const DEFAULT_REPORT_RATE_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_REPORT_RATE_DAY_MAX = 20;

export interface ReportRateLimitConfig {
  shortWindowMs: number;
  shortMax: number;
  dayWindowMs: number;
  dayMax: number;
}

let shortWindow: SlidingWindowCounter | null = null;
let dayWindow: SlidingWindowCounter | null = null;
let windowSignature = "";
let nowFn = () => Date.now();

export function readReportRateLimitConfig(
  env: NodeJS.ProcessEnv = process.env,
): ReportRateLimitConfig {
  return {
    shortWindowMs: readPositiveInt(env.REPORT_RATE_SHORT_WINDOW_MS, DEFAULT_REPORT_RATE_SHORT_WINDOW_MS),
    shortMax: readPositiveInt(env.REPORT_RATE_SHORT_MAX, DEFAULT_REPORT_RATE_SHORT_MAX),
    dayWindowMs: readPositiveInt(env.REPORT_RATE_DAY_WINDOW_MS, DEFAULT_REPORT_RATE_DAY_WINDOW_MS),
    dayMax: readPositiveInt(env.REPORT_RATE_DAY_MAX, DEFAULT_REPORT_RATE_DAY_MAX),
  };
}

function windows(env: NodeJS.ProcessEnv): {
  short: SlidingWindowCounter;
  day: SlidingWindowCounter;
  config: ReportRateLimitConfig;
} {
  const config = readReportRateLimitConfig(env);
  const signature = `${config.shortWindowMs}:${config.shortMax}:${config.dayWindowMs}:${config.dayMax}`;
  if (!shortWindow || !dayWindow || windowSignature !== signature) {
    shortWindow = new SlidingWindowCounter(config.shortWindowMs, config.shortMax, () => nowFn());
    dayWindow = new SlidingWindowCounter(config.dayWindowMs, config.dayMax, () => nowFn());
    windowSignature = signature;
  }
  return { short: shortWindow, day: dayWindow, config };
}

export function setReportRateLimitNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

export function resetReportRateLimitForTests(): void {
  shortWindow = null;
  dayWindow = null;
  windowSignature = "";
  nowFn = () => Date.now();
}

export interface ReportRateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

/** Count one report attempt. Does not record a hit when the caller is already over a cap. */
export function tryConsumeReportRateLimit(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  now = nowFn(),
): ReportRateLimitResult {
  const { short, day, config } = windows(env);
  const shortCount = short.count(userId, now);
  const dayCount = day.count(userId, now);
  if (shortCount >= config.shortMax || dayCount >= config.dayMax) {
    return {
      allowed: false,
      retryAfterSec: retryAfterSec(shortCount >= config.shortMax ? config.shortWindowMs : config.dayWindowMs),
    };
  }
  short.tryHit(userId, now);
  day.tryHit(userId, now);
  return { allowed: true, retryAfterSec: 0 };
}

function retryAfterSec(windowMs: number): number {
  return Math.max(1, Math.ceil(windowMs / 1000));
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}
