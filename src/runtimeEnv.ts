export const DEFAULT_PORT = 2567;
export const DEFAULT_SHUTDOWN_GRACE_MS = 3000;

export interface RuntimeEnv {
  port: number;
  nodeEnv: string;
  shutdownGraceMs: number;
}

/**
 * Apply process defaults after `.env` is loaded.
 * Missing `NODE_ENV` becomes `development` for local runs.
 * `ALLOW_DEV_TOOLS` is defaulted to `"1"` only in development, never in production.
 */
export function applyRuntimeEnv(env: NodeJS.ProcessEnv = process.env): RuntimeEnv {
  if (!env.NODE_ENV) {
    env.NODE_ENV = "development";
  }
  if (env.NODE_ENV === "development" && env.ALLOW_DEV_TOOLS === undefined) {
    env.ALLOW_DEV_TOOLS = "1";
  }
  return {
    port: readPort(env),
    nodeEnv: env.NODE_ENV,
    shutdownGraceMs: readShutdownGraceMs(env),
  };
}

export function readPort(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.PORT);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PORT;
}

export function readShutdownGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env.SHUTDOWN_GRACE_MS !== undefined && env.SHUTDOWN_GRACE_MS !== "") {
    const parsed = Number(env.SHUTDOWN_GRACE_MS);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  if (env.NODE_ENV === "test") return 0;
  return DEFAULT_SHUTDOWN_GRACE_MS;
}
