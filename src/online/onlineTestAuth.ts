import { SignJWT, decodeJwt } from "jose";

/** Issuer that marks a harness/sim token. Never accepted unless `NODE_ENV=test`. */
export const ONLINE_TEST_TOKEN_ISSUER = "fizzbuzz-online-test";

/** HMAC secret used only in `NODE_ENV=test`. Override with `ONLINE_TEST_AUTH_SECRET`. */
export const DEFAULT_ONLINE_TEST_AUTH_SECRET = "fizzbuzz-online-test-secret";

export const ONLINE_TEST_TOKEN_KID = "fizzbuzz-online-test";

export const ONLINE_TEST_TOKEN_AUDIENCE = "authenticated";

export interface OnlineTestTokenClaims {
  userId: string;
  displayName: string;
}

export function isOnlineTestAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test";
}

export function resolveOnlineTestAuthSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ONLINE_TEST_AUTH_SECRET?.trim();
  return configured || DEFAULT_ONLINE_TEST_AUTH_SECRET;
}

export function isOnlineTestToken(token: string): boolean {
  try {
    const payload = decodeJwt(token);
    return payload.iss === ONLINE_TEST_TOKEN_ISSUER;
  } catch {
    return false;
  }
}

export async function signOnlineTestToken(
  claims: OnlineTestTokenClaims,
  env: NodeJS.ProcessEnv = process.env,
  expiresIn: string | number = "2h",
): Promise<string> {
  const secret = new TextEncoder().encode(resolveOnlineTestAuthSecret(env));
  return new SignJWT({
    role: "authenticated",
    displayName: claims.displayName,
  })
    .setProtectedHeader({ alg: "HS256", kid: ONLINE_TEST_TOKEN_KID, typ: "JWT" })
    .setSubject(claims.userId)
    .setIssuer(ONLINE_TEST_TOKEN_ISSUER)
    .setAudience(ONLINE_TEST_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(secret);
}
