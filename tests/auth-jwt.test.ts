import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, it } from "node:test";
import { createJwksVerifier, TokenVerificationError } from "../src/auth/jwtVerify";
import { APPLE_JWKS_URL, GOOGLE_JWKS_URL, createAppleVerifier, createGoogleVerifier } from "../src/auth/providers";

const NOW_MS = 1_700_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const HOUR_MS = 60 * 60 * 1000;

function pair(): { publicKey: KeyObject; privateKey: KeyObject } {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

function jwkFor(publicKey: KeyObject, kid: string): Record<string, unknown> {
  const exported = publicKey.export({ format: "jwk" });
  return { ...exported, kid, alg: "RS256", use: "sig", kty: "RSA" };
}

function jwt(
  privateKey: KeyObject,
  payload: Record<string, unknown>,
  kid: string,
  alg = "RS256",
): string {
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${body}`;
  if (alg === "none") return `${input}.not-a-signature`;
  const signature = sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}

function verifier(keys: Array<Record<string, unknown>>, options?: { now?: () => number; fail?: "status" | "throw" }) {
  const calls: string[] = [];
  let remaining = keys;
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    if (options?.fail === "throw") throw new Error("network down");
    if (options?.fail === "status") return new Response("nope", { status: 500 });
    const body = remaining.length > 0 ? remaining : keys;
    remaining = keys;
    return Response.json({ keys: body });
  };
  return {
    calls,
    verify: createJwksVerifier({
      jwksUrl: "https://keys.example.test/jwks",
      fetchImpl,
      now: options?.now ?? (() => NOW_MS),
    }).verify,
    setKeys(next: Array<Record<string, unknown>>) {
      remaining = next;
    },
  };
}

const audiences = ["client-id"];
const issuers = ["https://accounts.google.com", "accounts.google.com"];

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: "user-sub",
    iss: "https://accounts.google.com",
    aud: "client-id",
    exp: NOW_SEC + 3600,
    email: "User@Example.com",
    name: "Ada",
    ...overrides,
  };
}

describe("JWKS id token verifier", () => {
  it("accepts a signed token with a matching issuer, audience, and expiry", async () => {
    const keys = pair();
    const check = verifier([jwkFor(keys.publicKey, "kid-1")]);
    const identity = await check.verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers });
    assert.deepEqual(identity, { sub: "user-sub", email: "User@Example.com", name: "Ada" });
    assert.deepEqual(check.calls, ["https://keys.example.test/jwks"]);
  });

  it("accepts either Google issuer and an audience list", async () => {
    const keys = pair();
    const check = verifier([jwkFor(keys.publicKey, "kid-1")]);
    await check.verify(jwt(keys.privateKey, claims({ iss: "accounts.google.com", aud: ["other", "client-id"] }), "kid-1"), {
      audiences,
      issuers,
    });
  });

  it("rejects a bad signature, the wrong key, alg none, and a malformed token", async () => {
    const keys = pair();
    const other = pair();
    const check = verifier([jwkFor(keys.publicKey, "kid-1")]);
    const token = jwt(keys.privateKey, claims(), "kid-1");
    const dot = token.lastIndexOf(".");
    const signature = token.slice(dot + 1);
    const middle = Math.floor(signature.length / 2);
    const flippedChar = signature[middle] === "A" ? "B" : "A";
    const flipped = `${token.slice(0, dot + 1)}${signature.slice(0, middle)}${flippedChar}${signature.slice(middle + 1)}`;
    await assert.rejects(() => check.verify(flipped, { audiences, issuers }), TokenVerificationError);
    await assert.rejects(
      () => check.verify(jwt(other.privateKey, claims(), "kid-1"), { audiences, issuers }),
      (err: unknown) => err instanceof TokenVerificationError && err.status === 401,
    );
    await assert.rejects(
      () => check.verify(jwt(keys.privateKey, claims(), "kid-1", "none"), { audiences, issuers }),
      TokenVerificationError,
    );
    await assert.rejects(() => check.verify("not-a-jwt", { audiences, issuers }), TokenVerificationError);
  });

  it("rejects the wrong issuer, audience, subject, expiry, and not-before", async () => {
    const keys = pair();
    const check = verifier([jwkFor(keys.publicKey, "kid-1")]);
    const cases = [
      claims({ iss: "https://evil.example" }),
      claims({ aud: "someone-else" }),
      claims({ sub: "" }),
      claims({ exp: NOW_SEC - 60 }),
      claims({ nbf: NOW_SEC + 61 }),
    ];
    for (const payload of cases) {
      await assert.rejects(
        () => check.verify(jwt(keys.privateKey, payload, "kid-1"), { audiences, issuers }),
        (err: unknown) => err instanceof TokenVerificationError && err.status === 401,
      );
    }
    await check.verify(jwt(keys.privateKey, claims({ exp: NOW_SEC - 59 }), "kid-1"), { audiences, issuers });
    await check.verify(jwt(keys.privateKey, claims({ nbf: NOW_SEC + 60 }), "kid-1"), { audiences, issuers });
  });

  it("refetches JWKS when the key id is new and again after the cache expires", async () => {
    const keys = pair();
    const published = jwkFor(keys.publicKey, "kid-1");
    let now = NOW_MS;
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      const body = calls === 1 ? [] : [published];
      return Response.json({ keys: body });
    };
    const verify = createJwksVerifier({
      jwksUrl: "https://keys.example.test/jwks",
      fetchImpl,
      now: () => now,
    }).verify;
    await verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers });
    assert.equal(calls, 2);
    await verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers });
    assert.equal(calls, 2);
    now += HOUR_MS + 1;
    await verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers });
    assert.equal(calls, 3);
  });

  it("reports an unavailable key set as 503 and an empty audience as 503", async () => {
    const keys = pair();
    const down = verifier([jwkFor(keys.publicKey, "kid-1")], { fail: "status" });
    await assert.rejects(
      () => down.verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers }),
      (err: unknown) => err instanceof TokenVerificationError && err.status === 503,
    );
    const offline = verifier([jwkFor(keys.publicKey, "kid-1")], { fail: "throw" });
    await assert.rejects(
      () => offline.verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers }),
      (err: unknown) => err instanceof TokenVerificationError && err.status === 503,
    );
    const check = verifier([jwkFor(keys.publicKey, "kid-1")]);
    await assert.rejects(
      () => check.verify(jwt(keys.privateKey, claims(), "kid-1"), { audiences: [], issuers }),
      (err: unknown) => err instanceof TokenVerificationError && err.status === 503,
    );
    assert.deepEqual(check.calls, []);
  });

  it("requests Google's and Apple's published JWKS urls", async () => {
    const keys = pair();
    const googleCalls: string[] = [];
    const appleCalls: string[] = [];
    const google = createGoogleVerifier({
      now: () => NOW_MS,
      fetchImpl: async (input) => {
        googleCalls.push(String(input));
        return Response.json({ keys: [jwkFor(keys.publicKey, "kid-1")] });
      },
    });
    const apple = createAppleVerifier({
      now: () => NOW_MS,
      fetchImpl: async (input) => {
        appleCalls.push(String(input));
        return Response.json({ keys: [jwkFor(keys.publicKey, "kid-1")] });
      },
    });
    await google(jwt(keys.privateKey, claims(), "kid-1"), { audiences, issuers });
    await apple(jwt(keys.privateKey, claims({ iss: "https://appleid.apple.com" }), "kid-1"), {
      audiences,
      issuers: ["https://appleid.apple.com"],
    });
    assert.deepEqual(googleCalls, [GOOGLE_JWKS_URL]);
    assert.deepEqual(appleCalls, [APPLE_JWKS_URL]);
  });
});
