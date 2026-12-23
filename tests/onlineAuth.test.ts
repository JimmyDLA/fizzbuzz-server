import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type CryptoKey,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from "jose";
import { LobbyRoom } from "../src/rooms/LobbyRoom";
import {
  DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
  ONLINE_AUTH_SIGN_IN_MESSAGE,
  OnlineAuthError,
  OnlineAuthErrorCode,
  clearOnlineBanCache,
  extractOnlineAccessToken,
  resetOnlineAuthForTests,
  resolveSupabaseJwksUrl,
  verifyOnlineJoinAuth,
  type ActiveBan,
  type OnlineAuthDeps,
  type OnlineJoinAuthRequest,
} from "../src/online/onlineAuth";
import {
  SESSION_REPLACED_CLOSE_CODE,
  SESSION_REPLACED_CODE,
  SESSION_REPLACED_EVENT,
  SESSION_REPLACED_MESSAGE,
  clearOnlineSessionRegistry,
  getRegisteredSession,
  registerSession,
  unregisterSession,
  type OnlineSessionClient,
} from "../src/online/onlineSessionRegistry";
import { client } from "./helpers";

const SUPABASE_URL = "https://example.supabase.co";
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DISPLAY_NAME = "Ada";
const KID = "online-auth-test";

interface SigningKeys {
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
  jwks: JWTVerifyGetKey;
  alg: "ES256" | "RS256";
}

let ecKeys: SigningKeys;
let rsaKeys: SigningKeys;
let otherEcKeys: SigningKeys;

async function makeKeys(alg: "ES256" | "RS256"): Promise<SigningKeys> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const exported = await exportJWK(publicKey);
  const publicJwk = { ...exported, kid: KID, alg, use: "sig" };
  const jwks = createLocalJWKSet({ keys: [publicJwk] } as JSONWebKeySet);
  return { privateKey, publicJwk, jwks, alg };
}

async function signToken(
  keys: SigningKeys,
  claims: Record<string, unknown> = {},
  options: {
    issuer?: string;
    audience?: string;
    expiresAt?: number | string;
    subject?: string;
  } = {},
): Promise<string> {
  const jwt = new SignJWT({
    role: "authenticated",
    ...claims,
  })
    .setProtectedHeader({ alg: keys.alg, kid: KID, typ: "JWT" })
    .setSubject(options.subject ?? USER_ID)
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? "authenticated")
    .setIssuedAt();

  if (options.expiresAt === undefined) {
    jwt.setExpirationTime("2h");
  } else {
    jwt.setExpirationTime(options.expiresAt);
  }
  return jwt.sign(keys.privateKey);
}

function env(): NodeJS.ProcessEnv {
  return {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
  };
}

function deps(overrides: OnlineAuthDeps = {}): OnlineAuthDeps {
  return {
    env: env(),
    jwks: ecKeys.jwks,
    loadProfile: async (userId) => ({ userId, displayName: DISPLAY_NAME }),
    loadActiveBan: async () => null,
    ...overrides,
  };
}

async function expectAuthError(
  run: () => Promise<unknown>,
  code: OnlineAuthErrorCode,
  message?: string | RegExp,
): Promise<OnlineAuthError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof OnlineAuthError, `expected OnlineAuthError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (typeof message === "string") assert.equal(error.message, message);
    if (message instanceof RegExp) assert.match(error.message, message);
    return error;
  }
  assert.fail(`expected OnlineAuthError ${code}`);
}

function fakeSessionClient(sessionId: string): OnlineSessionClient & {
  sent: Array<{ type: string; payload: unknown }>;
  left: Array<{ code?: number; data?: string }>;
} {
  return {
    sessionId,
    sent: [],
    left: [],
    send(type, payload) {
      this.sent.push({ type, payload });
    },
    leave(code, data) {
      this.left.push({ code, data });
    },
  };
}

before(async () => {
  ecKeys = await makeKeys("ES256");
  rsaKeys = await makeKeys("RS256");
  otherEcKeys = await makeKeys("ES256");
});

afterEach(() => {
  resetOnlineAuthForTests();
  clearOnlineSessionRegistry();
});

describe("online access token extraction", () => {
  it("reads context.token, Authorization Bearer, options.accessToken, and options.token", () => {
    assert.equal(extractOnlineAccessToken({ context: { token: "from-context" } }), "from-context");
    assert.equal(
      extractOnlineAccessToken({
        context: { headers: new Headers({ authorization: "Bearer from-header" }) },
      }),
      "from-header",
    );
    assert.equal(
      extractOnlineAccessToken({ options: { accessToken: "from-access-token" } }),
      "from-access-token",
    );
    assert.equal(extractOnlineAccessToken({ options: { token: "from-options-token" } }), "from-options-token");
  });

  it("defaults the JWKS URL from SUPABASE_URL when SUPABASE_JWKS_URL is unset", () => {
    assert.equal(
      resolveSupabaseJwksUrl({ SUPABASE_URL }),
      `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`,
    );
    assert.equal(
      resolveSupabaseJwksUrl({
        SUPABASE_URL,
        SUPABASE_JWKS_URL: "https://keys.example.test/jwks.json",
      }),
      "https://keys.example.test/jwks.json",
    );
  });
});

describe("verifyOnlineJoinAuth", () => {
  it("accepts a valid ES256 JWT and returns the verified profile", async () => {
    const token = await signToken(ecKeys);
    const auth = await verifyOnlineJoinAuth(
      {
        options: { accessToken: token, name: "Imposter", userId: "client-supplied-id" },
      },
      deps(),
    );
    assert.deepEqual(auth, { userId: USER_ID, displayName: DISPLAY_NAME });
  });

  it("accepts a valid RS256 JWT against the local JWKS", async () => {
    const token = await signToken(rsaKeys);
    const auth = await verifyOnlineJoinAuth(
      { context: { token } },
      deps({ jwks: rsaKeys.jwks }),
    );
    assert.deepEqual(auth, { userId: USER_ID, displayName: DISPLAY_NAME });
  });

  it("loads the profile from the Supabase REST API with the service role key", async () => {
    const token = await signToken(ecKeys);
    const calls: Array<{ url: string; headers: HeadersInit | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: init?.headers });
      if (url.includes("/rest/v1/profiles")) {
        return Response.json([{ user_id: USER_ID, display_name: "Grace" }]);
      }
      if (url.includes("/rest/v1/bans")) {
        return Response.json([]);
      }
      return new Response("not found", { status: 404 });
    };

    const auth = await verifyOnlineJoinAuth(
      { token },
      {
        env: env(),
        jwks: ecKeys.jwks,
        fetchImpl,
      },
    );

    assert.deepEqual(auth, { userId: USER_ID, displayName: "Grace" });
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/rest\/v1\/profiles\?/);
    assert.match(calls[0].url, new RegExp(`user_id=eq\\.${USER_ID}`));
    const headers = calls[0].headers as Record<string, string>;
    assert.equal(headers.apikey, "service-role-test-key");
    assert.equal(headers.Authorization, "Bearer service-role-test-key");
    assert.match(calls[1].url, /\/rest\/v1\/bans\?/);
    assert.match(calls[1].url, /revoked_at=is\.null/);
    assert.match(calls[1].url, /expires_at\.is\.null/);
  });

  it("rejects a profile whose saved display name fails the filter", async () => {
    const token = await signToken(ecKeys);
    const error = await expectAuthError(
      () =>
        verifyOnlineJoinAuth(
          { token },
          deps({ loadProfile: async (userId) => ({ userId, displayName: "f.u.c.k" }) }),
        ),
      OnlineAuthErrorCode.DISPLAY_NAME_NOT_ALLOWED,
      DISPLAY_NAME_NOT_ALLOWED_JOIN_MESSAGE,
    );
    assert.equal(error.status, 403);
    assert.equal(error.message.toLowerCase().includes("fuck"), false);
  });

  it("rejects a missing token", async () => {
    await expectAuthError(
      () => verifyOnlineJoinAuth({ options: { name: "Ada" } }, deps()),
      OnlineAuthErrorCode.AUTH_REQUIRED,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects an expired JWT", async () => {
    const token = await signToken(ecKeys, {}, { expiresAt: Math.floor(Date.now() / 1000) - 30 });
    await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps()),
      OnlineAuthErrorCode.AUTH_EXPIRED,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects a JWT with the wrong audience", async () => {
    const token = await signToken(ecKeys, {}, { audience: "anon" });
    await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps()),
      OnlineAuthErrorCode.AUTH_INVALID,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects a JWT with the wrong issuer", async () => {
    const token = await signToken(ecKeys, {}, { issuer: "https://evil.example/auth/v1" });
    await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps()),
      OnlineAuthErrorCode.AUTH_INVALID,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects a JWT signed by a different key", async () => {
    const token = await signToken(otherEcKeys);
    await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps()),
      OnlineAuthErrorCode.AUTH_INVALID,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects anonymous guest tokens", async () => {
    const token = await signToken(ecKeys, { is_anonymous: true, role: "authenticated" });
    await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps()),
      OnlineAuthErrorCode.AUTH_INVALID,
      ONLINE_AUTH_SIGN_IN_MESSAGE,
    );
  });

  it("rejects a permanently banned user", async () => {
    const token = await signToken(ecKeys);
    const ban: ActiveBan = { reason: "cheating", expiresAt: null };
    const error = await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, deps({ loadActiveBan: async () => ban })),
      OnlineAuthErrorCode.USER_BANNED,
      /banned/i,
    );
    assert.match(error.message, /cheating/);
    assert.equal(error.status, 403);
  });

  it("rejects a user with a timed ban and includes the expiry", async () => {
    const token = await signToken(ecKeys);
    const expiresAt = "2026-12-31T00:00:00.000Z";
    const error = await expectAuthError(
      () =>
        verifyOnlineJoinAuth(
          { token },
          deps({ loadActiveBan: async () => ({ reason: "harassment", expiresAt }) }),
        ),
      OnlineAuthErrorCode.USER_BANNED,
    );
    assert.match(error.message, /harassment/);
    assert.match(error.message, /2026-12-31T00:00:00.000Z/);
  });

  it("allows a user whose ban is expired or revoked", async () => {
    const token = await signToken(ecKeys);
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/rest/v1/profiles")) {
        return Response.json([{ user_id: USER_ID, display_name: DISPLAY_NAME }]);
      }
      if (url.includes("/rest/v1/bans")) {
        // REST filter already excludes revoked and expired rows.
        return Response.json([]);
      }
      return new Response("not found", { status: 404 });
    };

    const auth = await verifyOnlineJoinAuth({ token }, { env: env(), jwks: ecKeys.jwks, fetchImpl });
    assert.deepEqual(auth, { userId: USER_ID, displayName: DISPLAY_NAME });
  });

  it("caches ban lookups for the TTL and refreshes after expiry", async () => {
    const token = await signToken(ecKeys);
    let now = 1_700_000_000_000;
    let lookups = 0;
    const authDeps = deps({
      now: () => now,
      banCacheTtlMs: 30_000,
      loadActiveBan: async () => {
        lookups += 1;
        return null;
      },
    });

    await verifyOnlineJoinAuth({ token }, authDeps);
    await verifyOnlineJoinAuth({ token }, authDeps);
    assert.equal(lookups, 1, "second join within the TTL should hit the ban cache");

    now += 30_001;
    await verifyOnlineJoinAuth({ token }, authDeps);
    assert.equal(lookups, 2, "lookup should run again after the TTL expires");

    clearOnlineBanCache();
    await verifyOnlineJoinAuth({ token }, authDeps);
    assert.equal(lookups, 3, "clearing the cache should force a fresh lookup");
  });
});

describe("duplicate online session replacement", () => {
  it("notifies and disconnects the old client, then registers the new client", () => {
    const first = fakeSessionClient("session-a");
    const second = fakeSessionClient("session-b");

    registerSession(USER_ID, first, "room-1");
    assert.equal(getRegisteredSession(USER_ID)?.client, first);

    registerSession(USER_ID, second, "room-2");

    assert.deepEqual(first.sent, [
      {
        type: SESSION_REPLACED_EVENT,
        payload: { code: SESSION_REPLACED_CODE, message: SESSION_REPLACED_MESSAGE },
      },
    ]);
    assert.deepEqual(first.left, [{ code: SESSION_REPLACED_CLOSE_CODE, data: SESSION_REPLACED_CODE }]);
    assert.equal(getRegisteredSession(USER_ID)?.client, second);
    assert.equal(getRegisteredSession(USER_ID)?.roomId, "room-2");
    assert.deepEqual(second.sent, []);
    assert.deepEqual(second.left, []);

    unregisterSession(USER_ID, first);
    assert.equal(getRegisteredSession(USER_ID)?.client, second, "old client leave must keep the replacement");

    unregisterSession(USER_ID, second);
    assert.equal(getRegisteredSession(USER_ID), undefined);
  });
});

describe("party lobby stays accountless", () => {
  it("lets LobbyRoom onAuth succeed with a display name and no access token", async () => {
    const room = new LobbyRoom();
    await room.onCreate({});
    const allowed = room.onAuth(client("party-1"), { name: "Party Player" }, { headers: new Headers() });
    assert.equal(allowed, true);
  });
});

describe("token sources for verifyOnlineJoinAuth", () => {
  it("accepts Authorization Bearer and options.token", async () => {
    const token = await signToken(ecKeys);
    const fromHeader = await verifyOnlineJoinAuth(
      { headers: { authorization: `Bearer ${token}` } } satisfies OnlineJoinAuthRequest,
      deps(),
    );
    const fromOptions = await verifyOnlineJoinAuth({ options: { token } }, deps());
    assert.equal(fromHeader.userId, USER_ID);
    assert.equal(fromOptions.displayName, DISPLAY_NAME);
  });
});
