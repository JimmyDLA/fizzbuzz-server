import { AsyncLocalStorage } from "node:async_hooks";
import { envFlagEnabled, readPositiveInt } from "./numbers";

/** Generous human tap ceiling, including multi-finger mashing. */
export const DEFAULT_MAX_TAPS_PER_SECOND = 25;
export const TAP_WINDOW_MS = 1000;

/** Token-bucket defaults: short bursts are fine; sustained floods disconnect. */
export const DEFAULT_MESSAGE_RATE_CAPACITY = 60;
export const DEFAULT_MESSAGE_RATE_REFILL_PER_SEC = 40;

export const DEFAULT_JOIN_WINDOW_MS = 60_000;
export const DEFAULT_JOIN_MAX_PER_IP = 30;
export const DEFAULT_JOIN_MAX_PER_ACCOUNT = 12;

export const SCREEN_PAINT_MIN_FINISH_MS = 1000;
export const SCREEN_PAINT_FINISH_COVERAGE = 98;
export const SCREEN_PAINT_MAX_COVERAGE_PER_SEC = 90;
export const SCREEN_PAINT_MAX_JUMP = 35;

export const PERFECTION_SHAPE_COUNT = 16;
export const DEFAULT_MAX_PLACES_PER_SECOND = 10;

export const DEFAULT_MAX_PUMPS_PER_SECOND = 16;

export const RATE_LIMIT_CLOSE_CODE = 4013;
export const RATE_LIMIT_CLOSE_REASON = "rate_limited";
export const RATE_LIMIT_EVENT = "rate_limited";
export const RATE_LIMIT_MESSAGE = "You were disconnected for sending messages too quickly.";

export const JOIN_RATE_LIMITED_CODE = "JOIN_RATE_LIMITED";
export const JOIN_RATE_LIMITED_MESSAGE = "Too many join attempts. Try again shortly.";

export interface SecurityConfig {
  maxTapsPerSecond: number;
  messageRateCapacity: number;
  messageRateRefillPerSec: number;
  joinThrottleEnabled: boolean;
  joinWindowMs: number;
  joinMaxPerIp: number;
  joinMaxPerAccount: number;
  trustProxy: boolean;
  maxPlacesPerSecond: number;
  maxPumpsPerSecond: number;
}

function defaultJoinThrottleEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production";
}

const testConfig = new AsyncLocalStorage<Partial<SecurityConfig>>();

/** Run a test with isolated limiter settings so parallel suites cannot leak env. */
export function runWithSecurityConfig<T>(override: Partial<SecurityConfig>, fn: () => T): T {
  return testConfig.run(override, fn);
}

export function readSecurityConfig(env: NodeJS.ProcessEnv = process.env): SecurityConfig {
  const base: SecurityConfig = {
    maxTapsPerSecond: readPositiveInt(env.MAX_TAPS_PER_SECOND, DEFAULT_MAX_TAPS_PER_SECOND),
    messageRateCapacity: readPositiveInt(env.MESSAGE_RATE_CAPACITY, DEFAULT_MESSAGE_RATE_CAPACITY),
    messageRateRefillPerSec: readPositiveInt(
      env.MESSAGE_RATE_REFILL_PER_SEC,
      DEFAULT_MESSAGE_RATE_REFILL_PER_SEC,
    ),
    joinThrottleEnabled: envFlagEnabled(env.JOIN_THROTTLE, defaultJoinThrottleEnabled(env)),
    joinWindowMs: readPositiveInt(env.JOIN_THROTTLE_WINDOW_MS, DEFAULT_JOIN_WINDOW_MS),
    joinMaxPerIp: readPositiveInt(env.JOIN_THROTTLE_MAX_PER_IP, DEFAULT_JOIN_MAX_PER_IP),
    joinMaxPerAccount: readPositiveInt(env.JOIN_THROTTLE_MAX_PER_ACCOUNT, DEFAULT_JOIN_MAX_PER_ACCOUNT),
    trustProxy: envFlagEnabled(env.TRUST_PROXY, false),
    maxPlacesPerSecond: readPositiveInt(env.MAX_PLACES_PER_SECOND, DEFAULT_MAX_PLACES_PER_SECOND),
    maxPumpsPerSecond: readPositiveInt(env.MAX_PUMPS_PER_SECOND, DEFAULT_MAX_PUMPS_PER_SECOND),
  };
  const override = testConfig.getStore();
  return override ? { ...base, ...override } : base;
}

export function readMaxTapsPerSecond(env: NodeJS.ProcessEnv = process.env): number {
  return readSecurityConfig(env).maxTapsPerSecond;
}
