import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import express from "express";
import type { AuthConfig, AuthLogger } from "../src/auth/config";
import type { ResetEmail } from "../src/auth/email";
import type { IdTokenVerifier, VerifiedIdentity } from "../src/auth/jwtVerify";
import { TokenVerificationError } from "../src/auth/jwtVerify";
import { verifyPassword } from "../src/auth/password";
import { APPLE_ISSUERS, GOOGLE_ISSUERS, GOOGLE_JWKS_URL, createGoogleVerifier } from "../src/auth/providers";
import { createAuthRouter, type AuthRouterOptions } from "../src/auth/routes";
import { createAuthStore, type AuthStore } from "../src/auth/store";
import { createHttpApp } from "../src/httpApp";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const INVALID_EMAIL = { error: "INVALID_EMAIL", message: "Enter a valid email address." };
const PASSWORD_TOO_SHORT = { error: "PASSWORD_TOO_SHORT", message: "Use at least 8 characters." };
const PASSWORD_TOO_LONG = { error: "PASSWORD_TOO_LONG", message: "Use at most 1024 characters." };
const EMAIL_EXISTS = { error: "EMAIL_EXISTS", message: "That email already has an account." };
const INVALID_CREDENTIALS = { error: "INVALID_CREDENTIALS", message: "Email or password is incorrect." };
const INVALID_OR_EXPIRED_TOKEN = {
  error: "INVALID_OR_EXPIRED_TOKEN",
  message: "This reset link is invalid or has expired.",
};
const UNAUTHORIZED = { error: "UNAUTHORIZED", message: "Unauthorized." };
const FORGOT_OK = { message: "Check your email for a reset link." };
const RESET_OK = { message: "Password updated." };

interface ApiResult {
  status: number;
  body: unknown;
  headers: Headers;
}

interface SessionBody {
  token: string;
  user: { id: string; email: string | null; provider: string };
}

function testConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    tokenSecret: "test-secret-value",
    dataFile: null,
    googleClientIds: [],
    appleClientIds: [],
    resetUrlBase: "fizzbuzz://reset-password",
    emailFrom: "noreply@fizzbuzz.test",
    webhookUrl: null,
    webhookSecret: null,
    smtp: null,
    ...overrides,
  };
}

function buildApp(options: AuthRouterOptions = {}) {
  const app = express();
  app.use(express.json());
  app.use("/auth", createAuthRouter({ logger: { warn() {}, error() {} }, ...options }));
  return app;
}

async function withServer(app: express.Express, fn: (base: string) => Promise<void>): Promise<void> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeServer(server);
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function api(base: string, path: string, init: {
  method?: string;
  json?: unknown;
  token?: string;
  headers?: Record<string, string>;
} = {}): Promise<ApiResult> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.json !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
    headers,
    body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
  });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body, headers: response.headers };
}

function expectError(result: ApiResult, status: number, body: Record<string, string>): void {
  assert.equal(result.status, status);
  assert.deepEqual(result.body, body);
}

function expectSession(result: ApiResult, status: number, expected: { email: string | null; provider: string }): SessionBody {
  assert.equal(result.status, status);
  const body = result.body as SessionBody;
  assert.deepEqual(Object.keys(body).sort(), ["token", "user"]);
  assert.match(body.token, /^[^.]+\.[^.]+$/);
  assert.deepEqual(Object.keys(body.user).sort(), ["email", "id", "provider"]);
  assert.equal(body.user.email, expected.email);
  assert.equal(body.user.provider, expected.provider);
  assert.match(body.user.id, /^[0-9a-f-]{36}$/i);
  return body;
}

describe("single player auth HTTP", { timeout: 20_000 }, () => {
  it("signs up, normalizes the email, and stores a scrypt hash", async () => {
    const store = createAuthStore();
    await withServer(buildApp({ config: testConfig(), store }), async (base) => {
      const created = await api(base, "/auth/signup", {
        json: { email: "  User@Example.COM ", password: "password123" },
      });
      const session = expectSession(created, 201, { email: "user@example.com", provider: "email" });
      const stored = await store.findUserByEmail("user@example.com");
      assert.ok(stored?.passwordHash);
      assert.equal(stored.passwordHash.includes("password123"), false);
      assert.match(stored.passwordHash, /^scrypt\$16384\$8\$1\$/);
      assert.equal(await verifyPassword("password123", stored.passwordHash), true);
      assert.equal(JSON.stringify(created.body).includes("password123"), false);

      const me = await api(base, "/auth/me", { token: session.token });
      assert.equal(me.status, 200);
      assert.deepEqual(me.body, { user: session.user });
      assert.equal(me.headers.get("cache-control"), "no-store");
    });
  });

  it("rejects invalid emails, short passwords, long passwords, and duplicate emails", async () => {
    await withServer(buildApp({ config: testConfig() }), async (base) => {
      expectError(await api(base, "/auth/signup", { method: "POST" }), 400, INVALID_EMAIL);
      expectError(await api(base, "/auth/signup", { json: { email: "not-an-email", password: "password123" } }), 400, INVALID_EMAIL);
      expectError(await api(base, "/auth/signup", { json: { email: "a@b", password: "password123" } }), 400, INVALID_EMAIL);
      expectError(await api(base, "/auth/signup", { json: { email: "user@example.com", password: "short" } }), 400, PASSWORD_TOO_SHORT);
      expectError(
        await api(base, "/auth/signup", { json: { email: "user@example.com", password: "x".repeat(1025) } }),
        400,
        PASSWORD_TOO_LONG,
      );
      const created = await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } });
      expectSession(created, 201, { email: "user@example.com", provider: "email" });
      expectError(
        await api(base, "/auth/signup", { json: { email: "USER@example.com", password: "short" } }),
        400,
        PASSWORD_TOO_SHORT,
      );
      expectError(
        await api(base, "/auth/signup", { json: { email: "USER@example.com", password: "password123" } }),
        409,
        EMAIL_EXISTS,
      );
    });
  });

  it("lets only one of two concurrent signups claim an email", async () => {
    await withServer(buildApp({ config: testConfig() }), async (base) => {
      const [first, second] = await Promise.all([
        api(base, "/auth/signup", { json: { email: "race@example.com", password: "password123" } }),
        api(base, "/auth/signup", { json: { email: "race@example.com", password: "password123" } }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [201, 409]);
    });
  });

  it("logs in with a normalized email and uses one error for a bad password or unknown email", async () => {
    await withServer(buildApp({ config: testConfig() }), async (base) => {
      await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } });
      const loggedIn = await api(base, "/auth/login", { json: { email: " USER@example.com ", password: "password123" } });
      expectSession(loggedIn, 200, { email: "user@example.com", provider: "email" });

      const wrong = await api(base, "/auth/login", { json: { email: "user@example.com", password: "wrong-password" } });
      const unknown = await api(base, "/auth/login", { json: { email: "missing@example.com", password: "password123" } });
      const short = await api(base, "/auth/login", { json: { email: "user@example.com", password: "short" } });
      const huge = await api(base, "/auth/login", { json: { email: "user@example.com", password: "x".repeat(1025) } });
      expectError(wrong, 401, INVALID_CREDENTIALS);
      expectError(unknown, 401, INVALID_CREDENTIALS);
      expectError(short, 401, INVALID_CREDENTIALS);
      expectError(huge, 401, INVALID_CREDENTIALS);
      assert.deepEqual(wrong.body, unknown.body);
    });
  });

  it("signs in with Google through the real verifier and again with an injected one", async () => {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const now = 1_700_000_000_000;
    const token = signedJwt(keys.privateKey, {
      sub: "google-sub",
      iss: "https://accounts.google.com",
      aud: "ios-client",
      exp: Math.floor(now / 1000) + 600,
      email: "Google.User@Example.com",
      name: "Ada",
    }, "kid-1");
    const urls: string[] = [];
    await withServer(buildApp({
      config: testConfig({ googleClientIds: ["ios-client", "web-client"] }),
      googleVerifier: createGoogleVerifier({
        now: () => now,
        fetchImpl: async (input) => {
          urls.push(String(input));
          return Response.json({ keys: [publicJwk(keys.publicKey, "kid-1")] });
        },
      }),
    }), async (base) => {
      const first = await api(base, "/auth/google", { json: { idToken: token } });
      const second = await api(base, "/auth/google", { json: { idToken: token } });
      const created = expectSession(first, 200, { email: "google.user@example.com", provider: "google" });
      const repeated = expectSession(second, 200, { email: "google.user@example.com", provider: "google" });
      assert.equal(repeated.user.id, created.user.id);
      assert.deepEqual(urls, [GOOGLE_JWKS_URL]);
    });

    const calls: Array<{ token: string; audiences: readonly string[]; issuers: readonly string[] }> = [];
    const store = createAuthStore();
    const googleVerifier: IdTokenVerifier = async (received, options) => {
      calls.push({ token: received, audiences: options.audiences, issuers: options.issuers });
      if (received === "bad") throw new Error("invalid signature");
      if (received === "down") throw new TokenVerificationError("JWKS fetch failed", 503);
      const email = received === "renamed" ? "Other@Example.com" : "Google.User@Example.com";
      return { sub: "google-sub", email, name: "Ada Lovelace" };
    };
    await withServer(buildApp({
      config: testConfig({ googleClientIds: ["ios-client"] }),
      store,
      googleVerifier,
    }), async (base) => {
      const first = expectSession(
        await api(base, "/auth/google", { json: { idToken: "good" } }),
        200,
        { email: "google.user@example.com", provider: "google" },
      );
      const renamed = expectSession(
        await api(base, "/auth/google", { json: { idToken: "renamed" } }),
        200,
        { email: "other@example.com", provider: "google" },
      );
      assert.equal(renamed.user.id, first.user.id);
      expectError(
        await api(base, "/auth/google", { json: { idToken: "bad" } }),
        401,
        { error: "INVALID_TOKEN", message: "Google sign-in could not be verified." },
      );
      expectError(
        await api(base, "/auth/google", { json: {} }),
        401,
        { error: "INVALID_TOKEN", message: "Google sign-in could not be verified." },
      );
      expectError(
        await api(base, "/auth/google", { json: { idToken: "down" } }),
        503,
        { error: "PROVIDER_UNAVAILABLE", message: "Google sign-in is temporarily unavailable." },
      );
      assert.equal(calls[0]?.token, "good");
      assert.deepEqual(calls[0]?.audiences, ["ios-client"]);
      assert.deepEqual(calls[0]?.issuers, [...GOOGLE_ISSUERS]);
      const stored = await store.findUserByProvider("google", "google-sub");
      assert.equal(stored?.name, "Ada Lovelace");
      assert.equal(stored?.email, "other@example.com");
    });
  });

  it("returns 503 for Google and Apple when the client ids are not configured and does not verify", async () => {
    let called = false;
    const verifier: IdTokenVerifier = async () => {
      called = true;
      return { sub: "should-not-run", email: null, name: null };
    };
    await withServer(buildApp({
      config: testConfig(),
      googleVerifier: verifier,
      appleVerifier: verifier,
    }), async (base) => {
      expectError(
        await api(base, "/auth/google", { json: { idToken: "token" } }),
        503,
        { error: "PROVIDER_NOT_CONFIGURED", message: "Google sign-in is not configured on the server." },
      );
      expectError(
        await api(base, "/auth/apple", { json: { identityToken: "token", email: "a@example.com" } }),
        503,
        { error: "PROVIDER_NOT_CONFIGURED", message: "Apple sign-in is not configured on the server." },
      );
      assert.equal(called, false);
    });
  });

  it("preserves the first Apple email and returns the same user on the next sign-in", async () => {
    const seen: VerifiedIdentity[] = [];
    const appleVerifier: IdTokenVerifier = async (token, options) => {
      assert.deepEqual(options.issuers, [...APPLE_ISSUERS]);
      assert.deepEqual(options.audiences, ["com.fizzbuzz.app"]);
      if (token === "bad") throw new Error("invalid");
      const identity = identities[token];
      if (!identity) throw new Error("unknown");
      seen.push(identity);
      return identity;
    };
    const identities: Record<string, VerifiedIdentity> = {
      first: { sub: "apple-sub", email: null, name: null },
      tokenEmail: { sub: "apple-sub", email: "Token@Example.com", name: null },
      later: { sub: "apple-sub", email: null, name: null },
    };
    const store = createAuthStore();
    await withServer(buildApp({
      config: testConfig({ appleClientIds: ["com.fizzbuzz.app"] }),
      store,
      appleVerifier,
    }), async (base) => {
      const first = expectSession(await api(base, "/auth/apple", {
        json: {
          identityToken: "first",
          email: " Apple.User@Example.com ",
          fullName: { givenName: "Ada", familyName: "Lovelace" },
        },
      }), 200, { email: "apple.user@example.com", provider: "apple" });
      const withTokenEmail = expectSession(await api(base, "/auth/apple", {
        json: { identityToken: "tokenEmail", email: "body@example.com", fullName: "Someone Else" },
      }), 200, { email: "apple.user@example.com", provider: "apple" });
      const later = expectSession(await api(base, "/auth/apple", {
        json: { identityToken: "later" },
      }), 200, { email: "apple.user@example.com", provider: "apple" });
      assert.equal(withTokenEmail.user.id, first.user.id);
      assert.equal(later.user.id, first.user.id);
      expectError(
        await api(base, "/auth/apple", { json: { identityToken: "bad" } }),
        401,
        { error: "INVALID_TOKEN", message: "Apple sign-in could not be verified." },
      );
      const stored = await store.findUserByProvider("apple", "apple-sub");
      assert.equal(stored?.name, "Ada Lovelace");
      assert.equal(stored?.email, "apple.user@example.com");
      assert.equal(seen.length, 3);
    });
  });

  it("fills an Apple email later and will not attach an email that another account owns", async () => {
    const appleVerifier: IdTokenVerifier = async (token) => {
      if (token === "no-email") return { sub: "apple-new", email: null, name: null };
      if (token === "with-email") return { sub: "apple-new", email: "later@example.com", name: null };
      return { sub: "apple-taken", email: "owner@example.com", name: null };
    };
    await withServer(buildApp({
      config: testConfig({ appleClientIds: ["com.fizzbuzz.app"] }),
      appleVerifier,
    }), async (base) => {
      await api(base, "/auth/signup", { json: { email: "owner@example.com", password: "password123" } });
      const blank = expectSession(
        await api(base, "/auth/apple", { json: { identityToken: "no-email" } }),
        200,
        { email: null, provider: "apple" },
      );
      const filled = expectSession(
        await api(base, "/auth/apple", { json: { identityToken: "with-email" } }),
        200,
        { email: "later@example.com", provider: "apple" },
      );
      assert.equal(filled.user.id, blank.user.id);
      const blocked = expectSession(
        await api(base, "/auth/apple", { json: { identityToken: "taken", email: "owner@example.com" } }),
        200,
        { email: null, provider: "apple" },
      );
      assert.notEqual(blocked.user.id, blank.user.id);
      expectError(
        await api(base, "/auth/signup", { json: { email: "later@example.com", password: "password123" } }),
        409,
        EMAIL_EXISTS,
      );
      const owner = expectSession(
        await api(base, "/auth/login", { json: { email: "owner@example.com", password: "password123" } }),
        200,
        { email: "owner@example.com", provider: "email" },
      );
      assert.notEqual(owner.user.id, blocked.user.id);
      expectError(
        await api(base, "/auth/login", { json: { email: "later@example.com", password: "password123" } }),
        401,
        INVALID_CREDENTIALS,
      );
    });
  });

  it("sends the same forgot-password response whether or not the account exists", async () => {
    const sent: ResetEmail[] = [];
    await withServer(buildApp({
      config: testConfig(),
      sendResetEmail: async (email) => {
        sent.push(email);
      },
    }), async (base) => {
      await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } });
      const existing = await api(base, "/auth/forgot-password", { json: { email: " USER@example.com " } });
      const missing = await api(base, "/auth/forgot-password", { json: { email: "missing@example.com" } });
      expectError(await api(base, "/auth/forgot-password", { json: { email: "nope" } }), 400, INVALID_EMAIL);
      assert.equal(existing.status, 200);
      assert.deepEqual(existing.body, FORGOT_OK);
      assert.deepEqual(missing.body, existing.body);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.to, "user@example.com");
      assert.equal(sent[0]?.resetUrl, `fizzbuzz://reset-password?token=${sent[0]?.token}`);
      assert.equal(JSON.stringify(existing.body).includes(sent[0]?.token ?? "missing-token"), false);
      assert.equal(JSON.stringify(missing.body).includes(sent[0]?.token ?? "missing-token"), false);
    });
  });

  it("still returns the generic forgot-password response when sending mail throws", async () => {
    const errors: string[] = [];
    const logger: AuthLogger = {
      warn() {},
      error(message) { errors.push(message); },
    };
    await withServer(buildApp({
      config: testConfig(),
      logger,
      sendResetEmail: async () => {
        throw new Error("smtp down raw-reset-token");
      },
    }), async (base) => {
      await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } });
      const result = await api(base, "/auth/forgot-password", { json: { email: "user@example.com" } });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, FORGOT_OK);
      assert.deepEqual(errors, ["[auth] Password reset email could not be sent."]);
      assert.equal(JSON.stringify(errors).includes("raw-reset-token"), false);
    });
  });

  it("resets a password, revokes old sessions, and rejects an expired or reused token", async () => {
    let now = 1_700_000_000_000;
    const sent: ResetEmail[] = [];
    const store = createAuthStore();
    await withServer(buildApp({
      config: testConfig(),
      store,
      now: () => now,
      resetTtlMs: 60 * 60 * 1000,
      sessionTtlMs: 60_000,
      sendResetEmail: async (email) => {
        sent.push(email);
      },
    }), async (base) => {
      const original = expectSession(
        await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } }),
        201,
        { email: "user@example.com", provider: "email" },
      );
      await api(base, "/auth/forgot-password", { json: { email: "user@example.com" } });
      const token = sent[0]?.token ?? "";
      expectError(
        await api(base, "/auth/reset-password", { json: { token, password: "short" } }),
        400,
        PASSWORD_TOO_SHORT,
      );
      expectError(
        await api(base, "/auth/reset-password", { json: { token, password: "x".repeat(1025) } }),
        400,
        PASSWORD_TOO_LONG,
      );
      const meBefore = await api(base, "/auth/me", { token: original.token });
      assert.equal(meBefore.status, 200);

      const updated = await api(base, "/auth/reset-password", { json: { token, password: "new-password" } });
      assert.equal(updated.status, 200);
      assert.deepEqual(updated.body, RESET_OK);
      expectError(await api(base, "/auth/me", { token: original.token }), 401, UNAUTHORIZED);
      expectError(await api(base, "/auth/reset-password", { json: { token, password: "another-password-1" } }), 400, INVALID_OR_EXPIRED_TOKEN);
      expectError(
        await api(base, "/auth/login", { json: { email: "user@example.com", password: "password123" } }),
        401,
        INVALID_CREDENTIALS,
      );
      const loggedIn = expectSession(
        await api(base, "/auth/login", { json: { email: "user@example.com", password: "new-password" } }),
        200,
        { email: "user@example.com", provider: "email" },
      );

      await api(base, "/auth/forgot-password", { json: { email: "user@example.com" } });
      const expiring = sent[1]?.token ?? "";
      now += 60 * 60 * 1000;
      expectError(
        await api(base, "/auth/reset-password", { json: { token: expiring, password: "brand-new-password" } }),
        400,
        INVALID_OR_EXPIRED_TOKEN,
      );
      expectSession(
        await api(base, "/auth/login", { json: { email: "user@example.com", password: "new-password" } }),
        200,
        { email: "user@example.com", provider: "email" },
      );

      now += 60_001;
      expectError(await api(base, "/auth/me", { token: loggedIn.token }), 401, UNAUTHORIZED);
      const stored = await store.findUserByEmail("user@example.com");
      assert.equal(await verifyPassword("new-password", stored?.passwordHash ?? ""), true);
      assert.equal(stored?.passwordHash?.includes(token), false);
    });
  });

  it("does not email a reset link for an OAuth-only account or an unknown address", async () => {
    const sent: string[] = [];
    const appleVerifier: IdTokenVerifier = async () => ({ sub: "apple-sub", email: "oauth@example.com", name: null });
    await withServer(buildApp({
      config: testConfig({ appleClientIds: ["com.fizzbuzz.app"] }),
      appleVerifier,
      sendResetEmail: async (email) => {
        sent.push(email.to);
      },
    }), async (base) => {
      await api(base, "/auth/apple", { json: { identityToken: "good" } });
      const oauth = await api(base, "/auth/forgot-password", { json: { email: "oauth@example.com" } });
      const missing = await api(base, "/auth/forgot-password", { json: { email: "nobody@example.com" } });
      assert.deepEqual(oauth.body, FORGOT_OK);
      assert.deepEqual(missing.body, FORGOT_OK);
      assert.deepEqual(sent, []);
    });
  });

  it("replaces an older reset token when a new one is issued", async () => {
    const sent: ResetEmail[] = [];
    await withServer(buildApp({
      config: testConfig(),
      sendResetEmail: async (email) => {
        sent.push(email);
      },
    }), async (base) => {
      await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } });
      await api(base, "/auth/forgot-password", { json: { email: "user@example.com" } });
      await api(base, "/auth/forgot-password", { json: { email: "user@example.com" } });
      expectError(
        await api(base, "/auth/reset-password", { json: { token: sent[0]?.token, password: "new-password" } }),
        400,
        INVALID_OR_EXPIRED_TOKEN,
      );
      const reset = await api(base, "/auth/reset-password", { json: { token: sent[1]?.token, password: "new-password" } });
      assert.deepEqual(reset.body, RESET_OK);
    });
  });

  it("requires a live bearer token for /auth/me and revokes it on logout", async () => {
    await withServer(buildApp({ config: testConfig() }), async (base) => {
      expectError(await api(base, "/auth/me"), 401, UNAUTHORIZED);
      expectError(await api(base, "/auth/me", { headers: { authorization: "Basic abc" } }), 401, UNAUTHORIZED);
      const created = expectSession(
        await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } }),
        201,
        { email: "user@example.com", provider: "email" },
      );
      const [payload, signature] = created.token.split(".");
      const flipped = `${payload}.${signature.slice(0, -1)}${signature.endsWith("a") ? "b" : "a"}`;
      expectError(await api(base, "/auth/me", { token: flipped }), 401, UNAUTHORIZED);
      expectError(await api(base, "/auth/me", { token: `${payload}x.${signature}` }), 401, UNAUTHORIZED);

      const loggedOut = await api(base, "/auth/logout", { method: "POST", token: created.token });
      assert.equal(loggedOut.status, 204);
      assert.equal(loggedOut.body, null);
      expectError(await api(base, "/auth/me", { token: created.token }), 401, UNAUTHORIZED);
      const again = await api(base, "/auth/logout", { method: "POST", token: created.token });
      assert.equal(again.status, 204);
      const anonymous = await api(base, "/auth/logout", { method: "POST" });
      assert.equal(anonymous.status, 204);

      const fresh = expectSession(
        await api(base, "/auth/login", { json: { email: "user@example.com", password: "password123" } }),
        200,
        { email: "user@example.com", provider: "email" },
      );
      const ignored = await api(base, "/auth/logout", { method: "POST", headers: { authorization: "Basic abc" } });
      assert.equal(ignored.status, 204);
      assert.equal((await api(base, "/auth/me", { token: fresh.token })).status, 200);
    });
  });

  it("reloads a JSON auth file so a restarted process can still log in", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fizzbuzz-auth-http-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "auth.json");
    const firstStore = createAuthStore({ filePath });
    await withServer(buildApp({ config: testConfig(), store: firstStore }), async (base) => {
      expectSession(
        await api(base, "/auth/signup", { json: { email: "user@example.com", password: "password123" } }),
        201,
        { email: "user@example.com", provider: "email" },
      );
    });
    const raw = await readFile(filePath, "utf8");
    assert.equal(raw.includes("password123"), false);
    assert.match(raw, /scrypt\$16384\$/);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    const restarted = createAuthStore({ filePath });
    await withServer(buildApp({ config: testConfig({ tokenSecret: "other-secret" }), store: restarted }), async (base) => {
      expectSession(
        await api(base, "/auth/login", { json: { email: "user@example.com", password: "password123" } }),
        200,
        { email: "user@example.com", provider: "email" },
      );
    });
  });

  it("serves auth on the same HTTP app as the game server, with CORS for mobile clients", async () => {
    await withServer(createHttpApp(), async (base) => {
      const preflight = await fetch(`${base}/auth/login`, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:8081",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      const allowHeaders = preflight.headers.get("access-control-allow-headers") ?? "";
      assert.match(allowHeaders, /authorization/i);
      assert.match(allowHeaders, /content-type/i);

      const created = await api(base, "/auth/signup", {
        json: { email: "user@example.com", password: "password123" },
        headers: { origin: "http://localhost:8081" },
      });
      const session = expectSession(created, 201, { email: "user@example.com", provider: "email" });
      assert.equal(created.headers.get("access-control-allow-origin"), "*");
      assert.equal((await api(base, "/auth/me", { token: session.token })).status, 200);
      expectError(
        await api(base, "/auth/google", { json: { idToken: "token" } }),
        503,
        { error: "PROVIDER_NOT_CONFIGURED", message: "Google sign-in is not configured on the server." },
      );
    });
  });
});

function publicJwk(publicKey: KeyObject, kid: string): Record<string, unknown> {
  const exported = publicKey.export({ format: "jwk" });
  return { ...exported, kid, alg: "RS256", use: "sig", kty: "RSA" };
}

function signedJwt(privateKey: KeyObject, payload: Record<string, unknown>, kid: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${body}`;
  const signature = sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}
