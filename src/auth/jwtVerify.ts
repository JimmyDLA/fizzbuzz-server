import { createPublicKey, verify as verifySignature } from "node:crypto";

export interface VerifiedIdentity {
  sub: string;
  email: string | null;
  name: string | null;
}

export interface VerifyOptions {
  issuers: readonly string[];
  audiences: readonly string[];
}

export type IdTokenVerifier = (token: string, options: VerifyOptions) => Promise<VerifiedIdentity>;

export class TokenVerificationError extends Error {
  readonly status: 401 | 503;

  constructor(message: string, status: 401 | 503 = 401) {
    super(message);
    this.name = "TokenVerificationError";
    this.status = status;
  }
}

const TOKEN_LIMIT = 8192;
const CLOCK_SKEW_SECONDS = 60;
const JWKS_TTL_MS = 60 * 60 * 1000;

interface RsaJwk {
  kid: string;
  n: string;
  e: string;
}

interface CachedKeys {
  keys: Map<string, RsaJwk>;
  fetchedAt: number;
}

interface ParsedToken {
  signingInput: string;
  signature: Buffer;
  kid: string;
  payloadSegment: string;
}

export function createJwksVerifier(options: {
  jwksUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): { verify: IdTokenVerifier } {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let cache: CachedKeys | null = null;

  async function loadKeys(force: boolean): Promise<Map<string, RsaJwk>> {
    if (!force && cache && now() - cache.fetchedAt < JWKS_TTL_MS) return cache.keys;
    let response: Response;
    try {
      response = await fetchImpl(options.jwksUrl);
    } catch {
      throw new TokenVerificationError("JWKS fetch failed", 503);
    }
    if (!response.ok) throw new TokenVerificationError("JWKS fetch failed", 503);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TokenVerificationError("JWKS fetch failed", 503);
    }
    const keys = parseJwks(body);
    cache = { keys, fetchedAt: now() };
    return keys;
  }

  return {
    async verify(token, verifyOptions) {
      if (verifyOptions.audiences.length === 0) {
        throw new TokenVerificationError("No audience configured", 503);
      }
      const parsed = parseToken(token);
      let keys = await loadKeys(false);
      let jwk = keys.get(parsed.kid);
      if (!jwk) {
        keys = await loadKeys(true);
        jwk = keys.get(parsed.kid);
      }
      if (!jwk || !signatureMatches(parsed.signingInput, parsed.signature, jwk)) {
        throw new TokenVerificationError("Invalid token signature", 401);
      }
      const payload = decodeJson(parsed.payloadSegment);
      assertClaims(payload, verifyOptions, now());
      return {
        sub: payload.sub as string,
        email: typeof payload.email === "string" ? payload.email : null,
        name: typeof payload.name === "string" ? payload.name : null,
      };
    },
  };
}

function parseToken(token: string): ParsedToken {
  if (typeof token !== "string" || token.length === 0 || token.length > TOKEN_LIMIT) {
    throw new TokenVerificationError("Malformed token", 401);
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new TokenVerificationError("Malformed token", 401);
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts;
  const header = decodeJson(headerSegment);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    throw new TokenVerificationError("Unsupported token", 401);
  }
  let signature: Buffer;
  try {
    signature = decodeBase64Url(signatureSegment);
  } catch {
    throw new TokenVerificationError("Malformed token", 401);
  }
  if (signature.length === 0) throw new TokenVerificationError("Malformed token", 401);
  return {
    signingInput: `${headerSegment}.${payloadSegment}`,
    signature,
    kid: header.kid,
    payloadSegment,
  };
}

function assertClaims(payload: Record<string, unknown>, options: VerifyOptions, nowMs: number): void {
  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 255) {
    throw new TokenVerificationError("Invalid subject", 401);
  }
  if (typeof payload.iss !== "string" || !options.issuers.includes(payload.iss)) {
    throw new TokenVerificationError("Invalid issuer", 401);
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const audienceOk = audiences.some((value) => typeof value === "string" && options.audiences.includes(value));
  if (!audienceOk) throw new TokenVerificationError("Invalid audience", 401);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec - CLOCK_SKEW_SECONDS) {
    throw new TokenVerificationError("Token expired", 401);
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > nowSec + CLOCK_SKEW_SECONDS)) {
    throw new TokenVerificationError("Token not yet valid", 401);
  }
}

function signatureMatches(signingInput: string, signature: Buffer, jwk: RsaJwk): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256" },
      format: "jwk",
    });
    return verifySignature("RSA-SHA256", Buffer.from(signingInput), key, signature);
  } catch {
    return false;
  }
}

function parseJwks(body: unknown): Map<string, RsaJwk> {
  const keys = new Map<string, RsaJwk>();
  if (!body || typeof body !== "object" || !Array.isArray((body as { keys?: unknown }).keys)) return keys;
  for (const entry of (body as { keys: unknown[] }).keys) {
    if (!entry || typeof entry !== "object") continue;
    const jwk = entry as Record<string, unknown>;
    if (jwk.kty !== "RSA") continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    if (typeof jwk.kid !== "string" || typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
    keys.set(jwk.kid, { kid: jwk.kid, n: jwk.n, e: jwk.e });
  }
  return keys;
}

function decodeJson(segment: string): Record<string, unknown> {
  let text: string;
  try {
    text = decodeBase64Url(segment).toString("utf8");
  } catch {
    throw new TokenVerificationError("Malformed token", 401);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TokenVerificationError("Malformed token", 401);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof TokenVerificationError) throw err;
    throw new TokenVerificationError("Malformed token", 401);
  }
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(segment)) {
    throw new TokenVerificationError("Malformed token", 401);
  }
  return Buffer.from(segment, "base64url");
}
