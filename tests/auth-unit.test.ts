import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadAuthConfig, PRODUCTION_SECRET_WARNING } from "../src/auth/config";
import { hashPassword, verifyPassword } from "../src/auth/password";
import { createAuthStore } from "../src/auth/store";
import { buildResetUrl, createResetToken, hashResetToken } from "../src/auth/tokens";
import type { AuthUser } from "../src/auth/types";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "fizzbuzz-auth-"));
  tempDirs.push(dir);
  return dir;
}

function emailUser(email: string, id = "user-1"): AuthUser {
  return {
    id,
    email,
    provider: "email",
    providerSubject: null,
    passwordHash: "scrypt$16384$8$1$" + "ab".repeat(16) + "$" + "cd".repeat(64),
    name: null,
    createdAt: 10,
  };
}

describe("auth config", () => {
  it("warns and uses a fresh ephemeral secret when production has no AUTH_TOKEN_SECRET", () => {
    const warnings: string[] = [];
    const first = loadAuthConfig({ NODE_ENV: "production", AUTH_TOKEN_SECRET: "   " }, (message) => warnings.push(message));
    const second = loadAuthConfig({ NODE_ENV: "production" }, () => undefined);
    assert.deepEqual(warnings, [PRODUCTION_SECRET_WARNING]);
    assert.equal(first.tokenSecret.length, 64);
    assert.notEqual(first.tokenSecret, second.tokenSecret);
  });

  it("does not warn in development or test and keeps a provided secret", () => {
    const warnings: string[] = [];
    loadAuthConfig({ NODE_ENV: "development" }, (message) => warnings.push(message));
    loadAuthConfig({ NODE_ENV: "test" }, (message) => warnings.push(message));
    const config = loadAuthConfig(
      { NODE_ENV: "production", AUTH_TOKEN_SECRET: "  super-secret  " },
      () => {
        throw new Error("should not warn");
      },
    );
    assert.deepEqual(warnings, []);
    assert.equal(config.tokenSecret, "super-secret");
  });

  it("parses provider ids and mail settings from the environment", () => {
    const config = loadAuthConfig({
      GOOGLE_CLIENT_IDS: " ios , android,, web ",
      APPLE_CLIENT_IDS: "com.fizzbuzz.app, com.fizzbuzz.service",
      AUTH_RESET_URL_BASE: " fizzbuzz://reset-password ",
      AUTH_EMAIL_FROM: " noreply@fizzbuzz.test ",
      AUTH_EMAIL_WEBHOOK_URL: " https://hooks.example.test/reset ",
      AUTH_EMAIL_WEBHOOK_SECRET: " hook-secret ",
      AUTH_DATA_FILE: " data/auth.json ",
      SMTP_HOST: " smtp.example.test ",
      SMTP_SECURE: "true",
      SMTP_USER: "smtp-user",
      SMTP_PASS: "smtp-pass",
    });
    assert.deepEqual(config.googleClientIds, ["ios", "android", "web"]);
    assert.deepEqual(config.appleClientIds, ["com.fizzbuzz.app", "com.fizzbuzz.service"]);
    assert.equal(config.resetUrlBase, "fizzbuzz://reset-password");
    assert.equal(config.emailFrom, "noreply@fizzbuzz.test");
    assert.equal(config.webhookUrl, "https://hooks.example.test/reset");
    assert.equal(config.webhookSecret, "hook-secret");
    assert.equal(config.dataFile, "data/auth.json");
    assert.deepEqual(config.smtp, {
      host: "smtp.example.test",
      port: 465,
      secure: true,
      user: "smtp-user",
      pass: "smtp-pass",
      from: "noreply@fizzbuzz.test",
    });
  });

  it("defaults SMTP to port 587 and lets SMTP_FROM override the from address", () => {
    const config = loadAuthConfig({
      SMTP_HOST: "smtp.example.test",
      SMTP_PORT: "2525",
      SMTP_SECURE: "yes",
      SMTP_FROM: "from@example.test",
      AUTH_EMAIL_FROM: "other@example.test",
    });
    assert.equal(config.smtp?.port, 2525);
    assert.equal(config.smtp?.secure, true);
    assert.equal(config.smtp?.from, "from@example.test");

    const fallback = loadAuthConfig({ SMTP_HOST: "smtp.example.test", SMTP_PORT: "nope" });
    assert.equal(fallback.smtp?.port, 587);
    assert.equal(fallback.smtp?.secure, false);
    assert.equal(fallback.smtp?.from, null);
  });
});

describe("password hashing", () => {
  it("stores a salted scrypt hash and checks it in constant time", async () => {
    const first = await hashPassword("password123");
    const second = await hashPassword("password123");
    assert.notEqual(first, second);
    assert.equal(first.includes("password123"), false);
    assert.match(first, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    assert.equal(await verifyPassword("password123", first), true);
    assert.equal(await verifyPassword("password1234", first), false);
    assert.equal(await verifyPassword("password123", "not-a-hash"), false);
    const expensive = first.replace("scrypt$16384$", "scrypt$1048576$");
    assert.equal(await verifyPassword("password123", expensive), false);
  });
});

describe("reset urls", () => {
  it("appends the token without dropping an existing query or hash", () => {
    assert.equal(buildResetUrl("fizzbuzz://reset-password", "a b"), "fizzbuzz://reset-password?token=a%20b");
    assert.equal(buildResetUrl("https://example.test/reset?x=1", "tok"), "https://example.test/reset?x=1&token=tok");
    assert.equal(buildResetUrl("app://reset#section", "tok"), "app://reset?token=tok#section");
    assert.equal(buildResetUrl("", "tok"), "");
  });
});

describe("auth store", () => {
  it("round-trips users, sessions, and hashed reset tokens through a JSON file", async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, "nested", "auth.json");
    const created = createAuthStore({ filePath });
    const inserted = await created.insertEmailUser(emailUser("User@Example.com", "user-1"));
    assert.equal(inserted.ok, true);
    await created.createSession({ id: "sess-1", userId: "user-1", createdAt: 10, expiresAt: 99 });
    const token = createResetToken();
    await created.issuePasswordReset({
      userId: "user-1",
      tokenHash: hashResetToken(token),
      expiresAt: 70,
      createdAt: 10,
    });

    const raw = await readFile(filePath, "utf8");
    assert.equal(raw.includes("password123"), false);
    assert.equal(raw.includes(token), false);
    assert.equal(raw.includes(hashResetToken(token)), true);
    assert.match(raw, /scrypt\$16384\$/);
    const mode = (await stat(filePath)).mode & 0o777;
    assert.equal(mode, 0o600);

    const reloaded = createAuthStore({ filePath });
    const user = await reloaded.findUserByEmail("user@example.com");
    assert.equal(user?.id, "user-1");
    assert.equal(user?.email, "user@example.com");
    const session = await reloaded.getSession("sess-1");
    assert.equal(session?.userId, "user-1");
    assert.equal(await reloaded.resetPasswordWithToken({
      tokenHash: hashResetToken(token),
      passwordHash: "scrypt$new",
      now: 20,
    }), "ok");
    assert.equal(await reloaded.getSession("sess-1"), null);
    assert.equal(await reloaded.resetPasswordWithToken({
      tokenHash: hashResetToken(token),
      passwordHash: "scrypt$again",
      now: 20,
    }), "invalid");
    const updated = await reloaded.findUserById("user-1");
    assert.equal(updated?.passwordHash, "scrypt$new");
  });

  it("refuses to load a corrupt file or two accounts that share an email", async () => {
    const dir = await tempDir();
    const corrupt = path.join(dir, "corrupt.json");
    await writeFile(corrupt, "{", "utf8");
    assert.throws(() => createAuthStore({ filePath: corrupt }), /Invalid auth data file/);
    assert.equal(await readFile(corrupt, "utf8"), "{");

    const duplicate = path.join(dir, "duplicate.json");
    await writeFile(duplicate, JSON.stringify({
      version: 1,
      users: [emailUser("A@example.com", "a"), emailUser("a@example.com", "b")],
      sessions: [],
      resets: [],
    }), "utf8");
    assert.throws(() => createAuthStore({ filePath: duplicate }), /Invalid auth data file/);
  });

  it("keeps provider emails unique and honors refresh versus preserve", async () => {
    const store = createAuthStore();
    const google = await store.upsertProviderUser({
      provider: "google",
      subject: "g-1",
      email: "a@example.com",
      name: "Ada",
      now: 1,
      emailPolicy: "refresh",
    });
    const renamed = await store.upsertProviderUser({
      provider: "google",
      subject: "g-1",
      email: "b@example.com",
      name: "Other",
      now: 2,
      emailPolicy: "refresh",
    });
    assert.equal(renamed.id, google.id);
    assert.equal(renamed.email, "b@example.com");
    assert.equal(renamed.name, "Ada");

    const apple = await store.upsertProviderUser({
      provider: "apple",
      subject: "a-1",
      email: "apple@example.com",
      name: "Grace",
      now: 3,
      emailPolicy: "preserve",
    });
    const again = await store.upsertProviderUser({
      provider: "apple",
      subject: "a-1",
      email: "other@example.com",
      name: "Grace Hopper",
      now: 4,
      emailPolicy: "preserve",
    });
    assert.equal(again.id, apple.id);
    assert.equal(again.email, "apple@example.com");
    assert.equal(again.name, "Grace");

    const conflict = await store.upsertProviderUser({
      provider: "google",
      subject: "g-2",
      email: "b@example.com",
      name: null,
      now: 5,
      emailPolicy: "refresh",
    });
    assert.equal(conflict.email, null);
    assert.notEqual(conflict.id, google.id);
  });
});
