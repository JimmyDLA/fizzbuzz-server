import { ServerError } from "@colyseus/core";
import { SlidingWindowCounter } from "./slidingWindow";
import {
  JOIN_RATE_LIMITED_CODE,
  JOIN_RATE_LIMITED_MESSAGE,
  readSecurityConfig,
} from "./securityConfig";
import { readClientIp, type IpSource } from "./clientIp";

export interface JoinThrottleAttempt {
  ip?: string;
  accountId?: string;
}

let ipWindow: SlidingWindowCounter | null = null;
let accountWindow: SlidingWindowCounter | null = null;
let nowFn = () => Date.now();
let checksSincePrune = 0;

let windowSignature = "";

function windows(): { ip: SlidingWindowCounter; account: SlidingWindowCounter; config: ReturnType<typeof readSecurityConfig> } {
  const config = readSecurityConfig();
  const signature = `${config.joinWindowMs}:${config.joinMaxPerIp}:${config.joinMaxPerAccount}`;
  if (!ipWindow || !accountWindow || windowSignature !== signature) {
    ipWindow = new SlidingWindowCounter(config.joinWindowMs, config.joinMaxPerIp, () => nowFn());
    accountWindow = new SlidingWindowCounter(config.joinWindowMs, config.joinMaxPerAccount, () => nowFn());
    windowSignature = signature;
  }
  return { ip: ipWindow, account: accountWindow, config };
}

export function setJoinThrottleNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

export function resetJoinThrottleForTests(): void {
  ipWindow = null;
  accountWindow = null;
  windowSignature = "";
  nowFn = () => Date.now();
  checksSincePrune = 0;
}

export function joinThrottleSnapshot(): { ipKeys: number; accountKeys: number } {
  return {
    ipKeys: ipWindow?.size() ?? 0,
    accountKeys: accountWindow?.size() ?? 0,
  };
}

export function formatJoinRateLimitError(): string {
  return `${JOIN_RATE_LIMITED_CODE}: ${JOIN_RATE_LIMITED_MESSAGE}`;
}

/**
 * Count one join / onAuth attempt. Throws 429 when the IP or account is over
 * the configured window. Disabled outside production unless JOIN_THROTTLE=1.
 */
export function assertJoinAllowed(attempt: JoinThrottleAttempt): void {
  const { ip, account, config } = windows();
  if (!config.joinThrottleEnabled) return;

  const now = nowFn();
  checksSincePrune += 1;
  if (checksSincePrune >= 32) {
    ip.prune(now);
    account.prune(now);
    checksSincePrune = 0;
  }

  if (attempt.ip) {
    const allowed = ip.tryHit(`ip:${attempt.ip}`, now);
    if (!allowed) {
      throw new ServerError(429, formatJoinRateLimitError());
    }
  }

  if (attempt.accountId) {
    const allowed = account.tryHit(`account:${attempt.accountId}`, now);
    if (!allowed) {
      throw new ServerError(429, formatJoinRateLimitError());
    }
  }
}

export function throttleJoinFromAuth(options: {
  context?: IpSource;
  accountId?: string;
  partyName?: string;
}): void {
  const ip = readClientIp(options.context);
  const accountId = options.accountId?.trim() || options.partyName?.trim().toLowerCase() || undefined;
  assertJoinAllowed({ ip, accountId });
}
