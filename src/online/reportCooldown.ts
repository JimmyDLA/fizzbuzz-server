/** Distinct reporters inside 24h that trigger a join cooldown. */
export const REPORT_COOLDOWN_DISTINCT_REPORTERS = 3;
/** Look-back window for the distinct-reporter auto-action. */
export const REPORT_COOLDOWN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Temporary join block applied after the auto-action fires. */
export const REPORT_COOLDOWN_MS = 60 * 60 * 1000;

export const REPORT_COOLDOWN_CODE = "REPORT_COOLDOWN";
export const REPORT_COOLDOWN_MESSAGE =
  "This account is on a short cooldown after several reports. Try again later.";

interface ReportCooldownRecord {
  cooldownUntil: number;
}

export interface ReportCooldownSnapshot {
  cooldownUntil: number | null;
  remainingMs: number;
  retryAfterSec: number;
}

const records = new Map<string, ReportCooldownRecord>();
let nowFn = () => Date.now();

function nowMs(): number {
  return nowFn();
}

function readUntil(userId: string, now: number): number {
  const existing = records.get(userId);
  if (!existing) return 0;
  if (existing.cooldownUntil <= now) {
    records.delete(userId);
    return 0;
  }
  return existing.cooldownUntil;
}

/** Start or refresh a 1-hour report cooldown for `userId`. */
export function applyReportCooldown(userId: string, now = nowMs()): ReportCooldownSnapshot {
  const cooldownUntil = now + REPORT_COOLDOWN_MS;
  records.set(userId, { cooldownUntil });
  return snapshotFromUntil(cooldownUntil, now);
}

export function getReportCooldownRemainingMs(userId: string, now = nowMs()): number {
  return Math.max(0, readUntil(userId, now) - now);
}

export function getReportCooldownUntil(userId: string, now = nowMs()): number | null {
  const remainingMs = getReportCooldownRemainingMs(userId, now);
  if (remainingMs <= 0) return null;
  return now + remainingMs;
}

export function getReportCooldownSnapshot(userId: string, now = nowMs()): ReportCooldownSnapshot {
  const cooldownUntil = readUntil(userId, now);
  return snapshotFromUntil(cooldownUntil, now);
}

export function formatReportCooldownMessage(remainingMs: number): string {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes > 0 && seconds > 0) {
    return `${REPORT_COOLDOWN_MESSAGE} Try again in ${minutes}m ${seconds}s.`;
  }
  if (minutes > 0) {
    return `${REPORT_COOLDOWN_MESSAGE} Try again in ${minutes}m.`;
  }
  return `${REPORT_COOLDOWN_MESSAGE} Try again in ${seconds}s.`;
}

export function resetReportCooldownForTests(): void {
  records.clear();
  nowFn = () => Date.now();
}

export function setReportCooldownNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

function snapshotFromUntil(cooldownUntil: number, now: number): ReportCooldownSnapshot {
  const remainingMs = Math.max(0, cooldownUntil - now);
  return {
    cooldownUntil: remainingMs > 0 ? cooldownUntil : null,
    remainingMs,
    retryAfterSec: remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0,
  };
}
