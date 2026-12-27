import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createHttpApp } from "../src/httpApp";
import {
  DISPLAY_NAME_COOLDOWN_MS,
  DISPLAY_NAME_TAKEN_IN_ROOM_MESSAGE,
  checkDisplayNameCooldown,
  normalizeDisplayName,
  setDisplayNameModerationHook,
  validateDisplayName,
} from "../src/online/displayName";

afterEach(() => {
  setDisplayNameModerationHook(null);
});

async function withServer(
  app: ReturnType<typeof createHttpApp>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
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

async function postValidate(
  base: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/display-name/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("normalizeDisplayName", () => {
  it("trims edges and collapses repeated internal spaces", () => {
    assert.equal(normalizeDisplayName("  Ada   Lovelace  "), "Ada Lovelace");
    assert.equal(normalizeDisplayName("\tBo\n"), "Bo");
  });
});

describe("validateDisplayName", () => {
  it("accepts letters, numbers, spaces, and simple punctuation", async () => {
    for (const name of ["Ada", "Player 1", "O'Neil", "Jean-Luc", "Dr. Who!", "a_b.c"]) {
      const result = await validateDisplayName(name);
      assert.equal(result.valid, true, name);
      if (result.valid) assert.equal(result.normalizedName, name);
    }
  });

  it("returns the normalized name for padded or spaced input", async () => {
    const result = await validateDisplayName("  Ada   Lovelace ");
    assert.deepEqual(result, { valid: true, normalizedName: "Ada Lovelace" });
  });

  it("rejects names shorter than 3 characters", async () => {
    const result = await validateDisplayName("Al");
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.equal(result.code, "too_short");
      assert.match(result.message, /at least 3/);
    }
    const blank = await validateDisplayName("   ");
    assert.equal(blank.valid, false);
    if (!blank.valid) assert.equal(blank.code, "too_short");
  });

  it("rejects names longer than 16 characters", async () => {
    const result = await validateDisplayName("abcdefghijklmnopq");
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.equal(result.code, "too_long");
      assert.match(result.message, /at most 16/);
    }
    const max = await validateDisplayName("abcdefghijklmnop");
    assert.equal(max.valid, true);
  });

  it("rejects emojis and other symbols", async () => {
    for (const name of ["Ada😀", "hi@you", "name#1", "wow?"]) {
      const result = await validateDisplayName(name);
      assert.equal(result.valid, false, name);
      if (!result.valid) assert.equal(result.code, "invalid_chars");
    }
  });

  it("returns not_allowed when a custom moderation hook rejects the name", async () => {
    const result = await validateDisplayName("NiceName", {
      moderationHook: () => ({ allowed: false, reason: "That name is reserved" }),
    });
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.equal(result.code, "not_allowed");
      assert.equal(result.message, "That name is reserved");
    }
  });

  it("uses the registered default moderation hook", async () => {
    setDisplayNameModerationHook((name) =>
      name.toLowerCase() === "blocked" ? { allowed: false, reason: "blocked by filter" } : { allowed: true },
    );
    const rejected = await validateDisplayName("Blocked");
    assert.equal(rejected.valid, false);
    if (!rejected.valid) {
      assert.equal(rejected.code, "not_allowed");
      assert.equal(rejected.message, "blocked by filter");
    }
    const accepted = await validateDisplayName("Allowed");
    assert.equal(accepted.valid, true);
  });

  it("rejects a name already taken in the room, case-insensitively", async () => {
    const result = await validateDisplayName("ada lovelace", {
      existingRoomNames: ["Ada Lovelace", "Bob"],
    });
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.equal(result.code, "taken_in_room");
      assert.equal(result.message, DISPLAY_NAME_TAKEN_IN_ROOM_MESSAGE);
    }
    const free = await validateDisplayName("Cal", { existingRoomNames: ["Ada Lovelace"] });
    assert.equal(free.valid, true);
  });
});

describe("checkDisplayNameCooldown", () => {
  const now = Date.parse("2026-12-20T00:00:00.000Z");

  it("always allows first-time onboarding", () => {
    assert.deepEqual(checkDisplayNameCooldown(null, now), {
      allowed: true,
      nextAllowedAt: null,
      remainingMs: 0,
    });
    assert.deepEqual(checkDisplayNameCooldown(undefined, now, false), {
      allowed: true,
      nextAllowedAt: null,
      remainingMs: 0,
    });
    const recent = new Date(now - 60_000).toISOString();
    const unconfirmed = checkDisplayNameCooldown(recent, now, false);
    assert.equal(unconfirmed.allowed, true);
    assert.equal(unconfirmed.remainingMs, 0);
  });

  it("blocks a rename inside the 7-day window", () => {
    const updatedAt = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const result = checkDisplayNameCooldown(updatedAt, now, true);
    assert.equal(result.allowed, false);
    assert.equal(result.remainingMs, DISPLAY_NAME_COOLDOWN_MS - 2 * 24 * 60 * 60 * 1000);
    assert.equal(result.nextAllowedAt, new Date(Date.parse(updatedAt) + DISPLAY_NAME_COOLDOWN_MS).toISOString());
    assert.match(result.reason ?? "", /again after/);
  });

  it("allows a rename after the 7-day window expires", () => {
    const updatedAt = new Date(now - DISPLAY_NAME_COOLDOWN_MS).toISOString();
    const result = checkDisplayNameCooldown(updatedAt, now, true);
    assert.deepEqual(result, { allowed: true, nextAllowedAt: null, remainingMs: 0 });
  });
});

describe("POST /api/display-name/validate", () => {
  it("returns a valid normalized name", async () => {
    await withServer(createHttpApp(), async (base) => {
      const result = await postValidate(base, { displayName: "  Ada   Lovelace " });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { valid: true, normalizedName: "Ada Lovelace" });
    });
  });

  it("returns too_short, too_long, and invalid_chars from the server rules", async () => {
    await withServer(createHttpApp(), async (base) => {
      const short = await postValidate(base, { displayName: "Al" });
      assert.equal(short.status, 200);
      assert.equal(short.body.valid, false);
      assert.equal(short.body.code, "too_short");

      const long = await postValidate(base, { displayName: "abcdefghijklmnopq" });
      assert.equal(long.body.code, "too_long");

      const invalid = await postValidate(base, { displayName: "Ada😀" });
      assert.equal(invalid.body.code, "invalid_chars");
    });
  });

  it("returns taken_in_room when existingRoomNames collide", async () => {
    await withServer(createHttpApp(), async (base) => {
      const result = await postValidate(base, {
        displayName: "ADA",
        existingRoomNames: ["Ada", "Bea"],
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.valid, false);
      assert.equal(result.body.code, "taken_in_room");
      assert.equal(result.body.message, DISPLAY_NAME_TAKEN_IN_ROOM_MESSAGE);
    });
  });

  it("returns not_allowed when the default moderation hook rejects", async () => {
    setDisplayNameModerationHook(() => ({ allowed: false, reason: "Please pick another name" }));
    await withServer(createHttpApp(), async (base) => {
      const result = await postValidate(base, { displayName: "AnyName" });
      assert.equal(result.body.valid, false);
      assert.equal(result.body.code, "not_allowed");
      assert.equal(result.body.message, "Please pick another name");
    });
  });

  it("leaves GET /health unchanged", async () => {
    await withServer(createHttpApp(), async (base) => {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const body = (await health.json()) as { status: string };
      assert.equal(body.status, "ok");
    });
  });
});
