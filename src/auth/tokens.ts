import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface SessionClaims {
  sid: string;
  uid: string;
  exp: number;
}

const TOKEN_LIMIT = 4096;

/**
 * HMAC-SHA256 session token. The signature covers the payload, and the server
 * still stores the session so logout can revoke it before `exp`.
 */
export function signSessionToken(claims: SessionClaims, secret: string): string {
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

/** Verifies the signature and shape. Expiry is enforced by the caller. */
export function readSessionToken(token: string, secret: string): SessionClaims | null {
  if (typeof token !== "string" || token.length === 0 || token.length > TOKEN_LIMIT) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const actualBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) return null;
  if (!timingSafeEqual(actualBuf, expectedBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<SessionClaims>;
    if (!parsed || typeof parsed.sid !== "string" || typeof parsed.uid !== "string" || typeof parsed.exp !== "number") {
      return null;
    }
    if (!parsed.sid || !parsed.uid || !Number.isFinite(parsed.exp)) return null;
    return { sid: parsed.sid, uid: parsed.uid, exp: parsed.exp };
  } catch {
    return null;
  }
}

export function createResetToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function buildResetUrl(base: string, token: string): string {
  if (!base) return "";
  const hashIndex = base.indexOf("#");
  const hash = hashIndex === -1 ? "" : base.slice(hashIndex);
  const withoutHash = hashIndex === -1 ? base : base.slice(0, hashIndex);
  const join = withoutHash.includes("?") ? "&" : "?";
  return `${withoutHash}${join}token=${encodeURIComponent(token)}${hash}`;
}
