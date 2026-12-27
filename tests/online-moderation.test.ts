import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import type { Client } from "@colyseus/core";
import { createHttpApp } from "../src/httpApp";
import {
  OnlineAuthError,
  OnlineAuthErrorCode,
  verifyOnlineJoinAuth,
} from "../src/online/onlineAuth";
import {
  createMemoryModerationStore,
  resetModerationStoreForTests,
  resolveModerationStore,
} from "../src/online/moderationStore";
import {
  REPORT_COOLDOWN_MS,
  resetReportCooldownForTests,
  setReportCooldownNowForTests,
} from "../src/online/reportCooldown";
import {
  resetReportRateLimitForTests,
  setReportRateLimitNowForTests,
} from "../src/online/reportRateLimit";
import { OnlineRoom, setOnlineJoinAuthForTests } from "../src/rooms/OnlineRoom";
import { resetOnlineIdleCooldownForTests } from "../src/online/onlineIdleCooldown";
import { signOnlineTestToken } from "../src/online/onlineTestAuth";

const REPORTER_A = "11111111-1111-4111-8111-111111111111";
const REPORTER_B = "22222222-2222-4222-8222-222222222222";
const REPORTER_C = "33333333-3333-4333-8333-333333333333";
const TARGET = "44444444-4444-4444-8444-444444444444";
const MATCH_ID = "55555555-5555-4555-8555-555555555555";

afterEach(() => {
  resetModerationStoreForTests();
  resetReportCooldownForTests();
  resetReportRateLimitForTests();
  resetOnlineIdleCooldownForTests();
  setOnlineJoinAuthForTests(null);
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

function moderationApp(userId: string, env: NodeJS.ProcessEnv = {}) {
  const store = createMemoryModerationStore();
  return createHttpApp({
    env,
    moderation: {
      env,
      store,
      verify: async (authorization) => {
        if (authorization !== `Bearer user:${userId}`) {
          throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_REQUIRED, "Please sign in again");
        }
        return { userId, displayName: "Tester" };
      },
    },
  });
}

function authHeader(userId: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer user:${userId}`,
  };
}

function bootOnlineRoom(): OnlineRoom {
  const room = new OnlineRoom();
  room.broadcast = (() => undefined) as OnlineRoom["broadcast"];
  room.onCreate({});
  return room;
}

describe("POST /api/online/reports", () => {
  it("rejects a missing JWT", async () => {
    await withServer(moderationApp(REPORTER_A), async (base) => {
      const response = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reportedUserId: TARGET, reason: "cheating" }),
      });
      assert.equal(response.status, 401);
    });
  });

  it("persists a report for the authenticated reporter and ignores a client-supplied reporter id", async () => {
    const store = createMemoryModerationStore();
    const app = createHttpApp({
      moderation: {
        store,
        verify: async () => ({ userId: REPORTER_A, displayName: "Ada" }),
      },
    });
    await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({
          reporterId: REPORTER_B,
          reportedUserId: TARGET,
          matchId: MATCH_ID,
          reason: "harassment",
          note: "  left the match on purpose  ",
        }),
      });
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), {
        reportedUserId: TARGET,
        reason: "harassment",
        matchId: MATCH_ID,
      });
    });
    const rows = await store.listReportsForUserSince(TARGET, "1970-01-01T00:00:00.000Z");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.reporterId, REPORTER_A);
    assert.equal(rows[0]?.note, "left the match on purpose");
  });

  it("rejects self-reports, invalid reasons, invalid UUIDs, and caps long notes", async () => {
    const store = createMemoryModerationStore();
    const app = createHttpApp({
      moderation: {
        store,
        verify: async () => ({ userId: REPORTER_A, displayName: "Ada" }),
      },
    });
    await withServer(app, async (base) => {
      const selfReport = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ reportedUserId: REPORTER_A, reason: "other" }),
      });
      assert.equal(selfReport.status, 400);
      assert.equal(((await selfReport.json()) as { error: string }).error, "SELF_REPORT");

      const badReason = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ reportedUserId: TARGET, reason: "griefing" }),
      });
      assert.equal(badReason.status, 400);
      assert.equal(((await badReason.json()) as { error: string }).error, "INVALID_REASON");

      const badId = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ reportedUserId: "not-a-uuid", reason: "other" }),
      });
      assert.equal(badId.status, 400);
      assert.equal(((await badId.json()) as { error: string }).error, "INVALID_REPORTED_USER_ID");

      const longNote = "n".repeat(520);
      const capped = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ reportedUserId: TARGET, reason: "offensive_name", note: `  ${longNote}  ` }),
      });
      assert.equal(capped.status, 201);
    });
    const rows = await store.listReportsForUserSince(TARGET, "1970-01-01T00:00:00.000Z");
    assert.equal(rows[0]?.note?.length, 500);
  });

  it("returns 429 REPORT_RATE_LIMITED after the short window cap", async () => {
    let now = 1_700_000_000_000;
    setReportRateLimitNowForTests(() => now);
    const app = createHttpApp({
      env: { REPORT_RATE_SHORT_MAX: "2", REPORT_RATE_DAY_MAX: "20" },
      moderation: {
        env: { REPORT_RATE_SHORT_MAX: "2", REPORT_RATE_DAY_MAX: "20" },
        store: createMemoryModerationStore(),
        verify: async () => ({ userId: REPORTER_A, displayName: "Ada" }),
        now: () => now,
      },
    });
    await withServer(app, async (base) => {
      for (let i = 0; i < 2; i++) {
        const ok = await fetch(`${base}/api/online/reports`, {
          method: "POST",
          headers: authHeader(REPORTER_A),
          body: JSON.stringify({ reportedUserId: TARGET, reason: "other" }),
        });
        assert.equal(ok.status, 201);
      }
      const limited = await fetch(`${base}/api/online/reports`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ reportedUserId: TARGET, reason: "other" }),
      });
      assert.equal(limited.status, 429);
      const body = (await limited.json()) as { error: string; retryAfterSec: number };
      assert.equal(body.error, "REPORT_RATE_LIMITED");
      assert.ok(body.retryAfterSec > 0);
    });
  });

  it("starts a 1-hour cooldown after 3 distinct reporters in 24h and OnlineRoom rejects the join", async () => {
    const store = createMemoryModerationStore();
    let now = Date.parse("2026-12-20T00:00:00.000Z");
    setReportCooldownNowForTests(() => now);

    async function reportAs(userId: string): Promise<void> {
      const app = createHttpApp({
        moderation: {
          store,
          now: () => now,
          verify: async () => ({ userId, displayName: "Reporter" }),
        },
      });
      await withServer(app, async (base) => {
        const response = await fetch(`${base}/api/online/reports`, {
          method: "POST",
          headers: authHeader(userId),
          body: JSON.stringify({ reportedUserId: TARGET, reason: "cheating" }),
        });
        assert.equal(response.status, 201);
      });
    }

    await reportAs(REPORTER_A);
    await reportAs(REPORTER_B);
    const room = bootOnlineRoom();
    setOnlineJoinAuthForTests(async () => ({ userId: TARGET, displayName: "Target" }));
    const allowed = await room.onAuth({ sessionId: "before" } as Client, {}, { headers: new Headers() });
    assert.equal(allowed.userId, TARGET);

    await reportAs(REPORTER_C);
    await assert.rejects(
      () => room.onAuth({ sessionId: "cooldown" } as Client, {}, { headers: new Headers() }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /REPORT_COOLDOWN/);
        assert.match(error.message, /cooldownUntil=/);
        assert.match(error.message, /retryAfterSec=/);
        return true;
      },
    );

    now += REPORT_COOLDOWN_MS;
    const after = await room.onAuth({ sessionId: "after" } as Client, {}, { headers: new Headers() });
    assert.equal(after.userId, TARGET);
  });
});

describe("online block endpoints", () => {
  it("creates, lists, repeats, and deletes a block for the authenticated user", async () => {
    const store = createMemoryModerationStore();
    const app = createHttpApp({
      moderation: {
        store,
        verify: async () => ({ userId: REPORTER_A, displayName: "Ada" }),
      },
    });
    await withServer(app, async (base) => {
      const created = await fetch(`${base}/api/online/blocks`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ blockedUserId: TARGET, blockerId: REPORTER_B }),
      });
      assert.equal(created.status, 200);
      assert.deepEqual(await created.json(), { blockedUserId: TARGET });

      const again = await fetch(`${base}/api/online/blocks`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ blockedUserId: TARGET }),
      });
      assert.equal(again.status, 200);

      const listed = await fetch(`${base}/api/online/blocks`, {
        headers: { authorization: `Bearer user:${REPORTER_A}` },
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(await listed.json(), { blockedUserIds: [TARGET] });

      const removed = await fetch(`${base}/api/online/blocks/${TARGET}`, {
        method: "DELETE",
        headers: { authorization: `Bearer user:${REPORTER_A}` },
      });
      assert.equal(removed.status, 200);
      assert.deepEqual(await removed.json(), { unblockedUserId: TARGET });

      const empty = await fetch(`${base}/api/online/blocks`, {
        headers: { authorization: `Bearer user:${REPORTER_A}` },
      });
      assert.deepEqual(await empty.json(), { blockedUserIds: [] });
    });
  });

  it("rejects a self-block and an invalid blocked user id", async () => {
    await withServer(moderationApp(REPORTER_A), async (base) => {
      const selfBlock = await fetch(`${base}/api/online/blocks`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ blockedUserId: REPORTER_A }),
      });
      assert.equal(selfBlock.status, 400);
      assert.equal(((await selfBlock.json()) as { error: string }).error, "SELF_BLOCK");

      const badId = await fetch(`${base}/api/online/blocks`, {
        method: "POST",
        headers: authHeader(REPORTER_A),
        body: JSON.stringify({ blockedUserId: "nope" }),
      });
      assert.equal(badId.status, 400);
      assert.equal(((await badId.json()) as { error: string }).error, "INVALID_BLOCKED_USER_ID");
    });
  });
});

describe("manual bans on OnlineRoom join", () => {
  it("rejects a banned player with USER_BANNED", async () => {
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    const room = bootOnlineRoom();
    setOnlineJoinAuthForTests(async (request) =>
      verifyOnlineJoinAuth(request, {
        env: { NODE_ENV: "test" },
        loadActiveBan: async () => ({ reason: "cheating", expiresAt: null }),
      }),
    );
    try {
      const token = await signOnlineTestToken({ userId: TARGET, displayName: "Target" });
      await assert.rejects(
        () =>
          room.onAuth(
            { sessionId: "banned" } as Client,
            { accessToken: token },
            { headers: new Headers() },
          ),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /USER_BANNED/);
          assert.match(error.message, /cheating/);
          return true;
        },
      );
    } finally {
      process.env.NODE_ENV = previousEnv;
    }
  });

  it("surfaces USER_BANNED from verifyOnlineJoinAuth through OnlineRoom.onAuth", async () => {
    const room = bootOnlineRoom();
    setOnlineJoinAuthForTests(async () => {
      throw new OnlineAuthError(
        OnlineAuthErrorCode.USER_BANNED,
        "You are banned. Reason: cheating",
        403,
      );
    });
    await assert.rejects(
      () => room.onAuth({ sessionId: "banned-2" } as Client, {}, { headers: new Headers() }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /USER_BANNED/);
        assert.match(error.message, /cheating/);
        return true;
      },
    );
  });
});

describe("moderation store default", () => {
  it("uses the in-memory store when Supabase is not configured", async () => {
    resetModerationStoreForTests();
    const store = resolveModerationStore({ env: {} });
    await store.upsertBlock(REPORTER_A, TARGET);
    assert.deepEqual(await store.listBlockedUserIds(REPORTER_A), [TARGET]);
  });
});
