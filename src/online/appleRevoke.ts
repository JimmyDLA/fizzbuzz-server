import { SignJWT, importPKCS8 } from "jose";

export const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
export const APPLE_REVOKE_AUDIENCE = "https://appleid.apple.com";

export interface AppleRevokeLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface AppleRevokeDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: AppleRevokeLogger;
}

export interface AppleRevokerConfig {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}

export function readAppleRevokerConfig(
  env: NodeJS.ProcessEnv = process.env,
): AppleRevokerConfig | null {
  const clientId = env.APPLE_CLIENT_ID?.trim();
  const teamId = env.APPLE_TEAM_ID?.trim();
  const keyId = env.APPLE_KEY_ID?.trim();
  const privateKey = normalizeApplePrivateKey(env.APPLE_PRIVATE_KEY);
  if (!clientId || !teamId || !keyId || !privateKey) return null;
  return { clientId, teamId, keyId, privateKey };
}

export function isAppleRevokerConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return readAppleRevokerConfig(env) !== null;
}

export function normalizeApplePrivateKey(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\\n/g, "\n");
}

/**
 * Revoke an Apple refresh token when Sign in with Apple is configured.
 * Missing env vars or a missing token is a structured no-op so account
 * deletion still succeeds in development.
 */
export async function revokeAppleRefreshToken(
  refreshToken: string | undefined,
  deps: AppleRevokeDeps = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? console;
  const token = refreshToken?.trim();
  const config = readAppleRevokerConfig(env);

  if (!config) {
    logger.info(JSON.stringify({
      event: "apple_revoke_skipped",
      reason: "APPLE_REVOKE_NOT_CONFIGURED",
      message: "Apple token revocation is not configured; continuing account deletion",
    }));
    return false;
  }

  if (!token) {
    logger.info(JSON.stringify({
      event: "apple_revoke_skipped",
      reason: "APPLE_REFRESH_TOKEN_MISSING",
      message: "No Apple refresh token was provided; continuing account deletion",
    }));
    return false;
  }

  try {
    const clientSecret = await createAppleClientSecret(config, deps.now?.() ?? Date.now());
    const fetchImpl = deps.fetchImpl ?? fetch;
    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: clientSecret,
      token,
      token_type_hint: "refresh_token",
    });
    const response = await fetchImpl(APPLE_REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!response.ok) {
      logger.warn(JSON.stringify({
        event: "apple_revoke_failed",
        status: response.status,
        message: "Apple token revocation failed; continuing account deletion",
      }));
      return false;
    }
    logger.info(JSON.stringify({
      event: "apple_revoke_succeeded",
      message: "Apple refresh token revoked",
    }));
    return true;
  } catch (error) {
    logger.error(JSON.stringify({
      event: "apple_revoke_failed",
      message: "Apple token revocation threw; continuing account deletion",
    }), error);
    return false;
  }
}

export async function createAppleClientSecret(
  config: AppleRevokerConfig,
  nowMs = Date.now(),
): Promise<string> {
  const issuedAt = Math.floor(nowMs / 1000);
  const key = await importPKCS8(config.privateKey, "ES256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: config.keyId })
    .setIssuer(config.teamId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 60 * 5)
    .setAudience(APPLE_REVOKE_AUDIENCE)
    .setSubject(config.clientId)
    .sign(key);
}
