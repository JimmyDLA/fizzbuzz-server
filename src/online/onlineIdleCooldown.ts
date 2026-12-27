import {
  ONLINE_IDLE_STRIKE_LIMIT,
  ONLINE_IDLE_STRIKE_WINDOW_MS,
  ONLINE_REQUEUE_COOLDOWN_MS,
} from "./onlineConstants";

interface IdleCooldownRecord {
  strikes: number[];
  cooldownUntil: number;
}

export interface IdleKickCooldown {
  cooldownUntil: number | null;
  remainingMs: number;
}

const records = new Map<string, IdleCooldownRecord>();
let nowFn = () => Date.now();

function nowMs(): number {
  return nowFn();
}

function pruneStrikes(strikes: number[], now: number): number[] {
  return strikes.filter((struckAt) => now - struckAt < ONLINE_IDLE_STRIKE_WINDOW_MS);
}

function readRecord(userId: string, now: number): IdleCooldownRecord {
  const existing = records.get(userId);
  if (!existing) return { strikes: [], cooldownUntil: 0 };
  const cooldownUntil = existing.cooldownUntil > now ? existing.cooldownUntil : 0;
  return {
    strikes: pruneStrikes(existing.strikes, now),
    cooldownUntil,
  };
}

function writeRecord(userId: string, record: IdleCooldownRecord): void {
  if (record.strikes.length === 0 && record.cooldownUntil <= 0) {
    records.delete(userId);
    return;
  }
  records.set(userId, record);
}

/** Record one idle kick. The 3rd strike inside 10 minutes starts a 5-minute cooldown. */
export function recordIdleKick(userId: string, now = nowMs()): IdleKickCooldown {
  const record = readRecord(userId, now);
  record.strikes.push(now);
  if (record.strikes.length >= ONLINE_IDLE_STRIKE_LIMIT) {
    record.cooldownUntil = now + ONLINE_REQUEUE_COOLDOWN_MS;
    record.strikes = [];
  }
  writeRecord(userId, record);
  return cooldownSnapshot(record, now);
}

export function getCooldownRemainingMs(userId: string, now = nowMs()): number {
  const record = readRecord(userId, now);
  writeRecord(userId, record);
  return Math.max(0, record.cooldownUntil - now);
}

export function getCooldownUntil(userId: string, now = nowMs()): number | null {
  const remainingMs = getCooldownRemainingMs(userId, now);
  if (remainingMs <= 0) return null;
  return now + remainingMs;
}

export function formatRequeueCooldownMessage(remainingMs: number): string {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes > 0 && seconds > 0) {
    return `You're on a short cooldown for not readying up. Try again in ${minutes}m ${seconds}s.`;
  }
  if (minutes > 0) {
    return `You're on a short cooldown for not readying up. Try again in ${minutes}m.`;
  }
  return `You're on a short cooldown for not readying up. Try again in ${seconds}s.`;
}

export function resetOnlineIdleCooldownForTests(): void {
  records.clear();
  nowFn = () => Date.now();
}

export function setOnlineIdleCooldownNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

function cooldownSnapshot(record: IdleCooldownRecord, now: number): IdleKickCooldown {
  const remainingMs = Math.max(0, record.cooldownUntil - now);
  return {
    cooldownUntil: remainingMs > 0 ? record.cooldownUntil : null,
    remainingMs,
  };
}
