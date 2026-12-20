import {
  ONLINE_FULL_ROOM_COUNTDOWN_MS,
  ONLINE_READY_DEADLINE_MS,
  ONLINE_READY_GATE_AUTO_READY_MS,
  ONLINE_START_COUNTDOWN_MS,
  MAX_ONLINE_PLAYERS,
} from "./onlineConstants";

/** Fast-match flag. Honored only when `NODE_ENV=test`. */
export const ONLINE_FAST_MATCH_ENV = "ONLINE_FAST_MATCH";

function readTestMs(envName: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  if (env.NODE_ENV !== "test") return fallback;
  const raw = env[envName]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function isOnlineFastMatch(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" && env[ONLINE_FAST_MATCH_ENV] === "1";
}

/** Scale a production delay when CI/soak fast-match timers are on. */
export function scaleTestDelay(ms: number, env: NodeJS.ProcessEnv = process.env): number {
  if (!isOnlineFastMatch(env)) return ms;
  return Math.max(1, Math.round(ms * 0.05));
}

export function onlineStartCountdownMs(connectedCount: number, env: NodeJS.ProcessEnv = process.env): number {
  const full = readTestMs("ONLINE_FULL_ROOM_COUNTDOWN_MS", ONLINE_FULL_ROOM_COUNTDOWN_MS, env);
  const normal = readTestMs("ONLINE_START_COUNTDOWN_MS", ONLINE_START_COUNTDOWN_MS, env);
  return connectedCount >= MAX_ONLINE_PLAYERS ? full : normal;
}

export function onlineReadyDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  return readTestMs("ONLINE_READY_DEADLINE_MS", ONLINE_READY_DEADLINE_MS, env);
}

export function onlineReadyGateAutoReadyMs(env: NodeJS.ProcessEnv = process.env): number {
  return readTestMs("ONLINE_READY_GATE_AUTO_READY_MS", ONLINE_READY_GATE_AUTO_READY_MS, env);
}

export function gameTickMs(env: NodeJS.ProcessEnv = process.env): number {
  return isOnlineFastMatch(env) ? 25 : 1000;
}

export function countdownPhaseSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return isOnlineFastMatch(env) ? 1 : 5;
}

export function postGameWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return isOnlineFastMatch(env) ? 20 : 3000;
}

export function defaultPlayingTimerSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return isOnlineFastMatch(env) ? 2 : 20;
}

export function playingTimerSecondsForCategory(category: string, env: NodeJS.ProcessEnv = process.env): number {
  if (isOnlineFastMatch(env)) {
    if (category === "Simon Says") return 1;
    if (category === "Stake Your Claim") return 1;
    return 2;
  }
  switch (category) {
    case "Math Problem":
      return 35;
    case "Trivia":
      return 60;
    case "Rock Paper Scissors":
      return 60;
    case "Cyclone":
      return 30;
    case "Balloon Inflate":
      return 30;
    case "Simon Says":
      return 5;
    case "Scrabble":
      return 45;
    case "Screen Painting":
      return 25;
    case "Perfection":
      return 40;
    case "Stake Your Claim":
      return 1;
    default:
      return 20;
  }
}
