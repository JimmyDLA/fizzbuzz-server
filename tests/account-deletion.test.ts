import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { CloseCode } from "@colyseus/core";
import { decodeJwt, exportPKCS8, generateKeyPair } from "jose";
import { createHttpApp } from "../src/httpApp";
import {
  createMemoryAccountDeletionStore,
  createSupabaseAccountDeletionStore,
  readMemoryAccountStateForTests,
  resetAccountDeletionStoreForTests,
  seedMemoryAccountForTests,
} from "../src/online/accountDeletionStore";
import { APPLE_REVOKE_URL } from "../src/online/appleRevoke";
import {
  OnlineAuthError,
  OnlineAuthErrorCode,
} from "../src/online/onlineAuth";
import {
  clearOnlineSessionRegistry,
  getRegisteredSession,
  registerSession,
} from "../src/online/onlineSessionRegistry";
import { DEFAULT_SUPPORT_EMAIL } from "../src/online/publicPages";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const MATCH_ID = "33333333-3333-4333-8333-333333333333";

afterEach(() => {
  resetAccountDeletionStoreForTests();
  clearOnlineSessionRegistry();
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

function deletionApp(
  userId: string,
  extras: {
    env?: NodeJS.ProcessEnv;
    accountDeletion?: NonNullable<Parameters<typeof createHttpApp>[0]>["accountDeletion"];
  } = {},
) {
  const env = { NODE_ENV: "test", ...(extras.env ?? {}) };
  return createHttpApp({
    env,
    accountDeletion: {
      store: extras.accountDeletion?.store ?? createMemoryAccountDeletionStore(),
      verifyUserId: extras.accountDeletion?.verifyUserId ?? (async (authorization) => {
        if (authorization !== `Bearer user:${userId}`) {
          throw new OnlineAuthError(OnlineAuthErrorCode.AUTH_REQUIRED, "Please sign in again");
        }
        return userId;
      }),
      fetchImpl: extras.accountDeletion?.fetchImpl,
      logger: extras.accountDeletion?.logger,
      listOnlineRooms: extras.accountDeletion?.listOnlineRooms ?? (async () => []),
      ...extras.accountDeletion,
      env,
    },
  });
}

function authHeader(userId: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer user:${userId}`,
  };
}

describe("DELETE /api/account", () => {
  it("rejects a missing JWT with 401", async () => {
    await withServer(deletionApp(USER_ID), async (base) => {
      const response = await fetch(`${base}/api/account`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: OTHER_ID }),
      });
      assert.equal(response.status, 401);
    });
  });

  it("kicks the caller out of an active online room before deleting", async () => {
    const leaves: Array<{ code?: number; data?: string }> = [];
    const client = {
      sessionId: "seat-1",
      send() { /* account_deleted notice */ },
      leave(code?: number, data?: string) {
        leaves.push({ code, data });
      },
    };
    registerSession(USER_ID, client, "online-room-1");
    seedMemoryAccountForTests({ userId: USER_ID, matchId: MATCH_ID, opponentId: OTHER_ID });

    await withServer(deletionApp(USER_ID), async (base) => {
      const response = await fetch(`${base}/api/account`, {
        method: "DELETE",
        headers: authHeader(USER_ID),
        body: JSON.stringify({ userId: OTHER_ID }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { deleted: true, appleRevoked: false });
    });

    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]?.code, CloseCode.CONSENTED);
    assert.equal(getRegisteredSession(USER_ID), undefined);
  });

  it("anonymizes shared match history and deletes owned rows plus the auth user", async () => {
    seedMemoryAccountForTests({
      userId: USER_ID,
      displayName: "Ada",
      matchId: MATCH_ID,
      opponentId: OTHER_ID,
      opponentName: "Bea",
    });

    await withServer(deletionApp(USER_ID), async (base) => {
      const response = await fetch(`${base}/api/account`, {
        method: "DELETE",
        headers: authHeader(USER_ID),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { deleted: true, appleRevoked: false });
    });

    const state = readMemoryAccountStateForTests();
    const deletedRow = state.matchPlayers.find((row) => row.displayName === "Deleted player");
    const opponentRow = state.matchPlayers.find((row) => row.userId === OTHER_ID);
    assert.ok(deletedRow);
    assert.equal(deletedRow?.userId, null);
    assert.equal(deletedRow?.matchId, MATCH_ID);
    assert.ok(opponentRow);
    assert.equal(opponentRow?.displayName, "Bea");
    assert.equal(state.matchWinners[MATCH_ID], null);
    assert.deepEqual(state.reports, []);
    assert.deepEqual(state.blocks, []);
    assert.equal(state.stats.includes(USER_ID), false);
    assert.equal(state.profiles.includes(USER_ID), false);
    assert.equal(state.authUsers.includes(USER_ID), false);
    assert.equal(state.profiles.includes(OTHER_ID), true);
    assert.equal(state.authUsers.includes(OTHER_ID), true);
  });

  it("no-ops Apple revocation when env vars are unset and still deletes", async () => {
    const logs: string[] = [];
    seedMemoryAccountForTests({ userId: USER_ID });
    await withServer(
      deletionApp(USER_ID, {
        env: { NODE_ENV: "test" },
        accountDeletion: {
          logger: {
            info(message) { logs.push(String(message)); },
            warn() { /* unused */ },
            error() { /* unused */ },
          },
        },
      }),
      async (base) => {
        const response = await fetch(`${base}/api/account`, {
          method: "DELETE",
          headers: authHeader(USER_ID),
          body: JSON.stringify({ appleRefreshToken: "apple-refresh" }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { deleted: true, appleRevoked: false });
      },
    );
    assert.ok(logs.some((line) => line.includes("APPLE_REVOKE_NOT_CONFIGURED")));
    assert.equal(readMemoryAccountStateForTests().authUsers.includes(USER_ID), false);
  });

  it("revokes an Apple refresh token when Apple env vars are configured", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const calls: Array<{ url: string; body: string }> = [];
    seedMemoryAccountForTests({ userId: USER_ID });

    await withServer(
      deletionApp(USER_ID, {
        env: {
          NODE_ENV: "test",
          APPLE_CLIENT_ID: "app.fizzbuzz.online",
          APPLE_TEAM_ID: "TEAMID1234",
          APPLE_KEY_ID: "KEYID1234",
          APPLE_PRIVATE_KEY: pem,
        },
        accountDeletion: {
          fetchImpl: async (input, init) => {
            calls.push({
              url: String(input),
              body: String(init?.body ?? ""),
            });
            return new Response("", { status: 200 });
          },
        },
      }),
      async (base) => {
        const response = await fetch(`${base}/api/account`, {
          method: "DELETE",
          headers: authHeader(USER_ID),
          body: JSON.stringify({ appleRefreshToken: "apple-refresh-token" }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { deleted: true, appleRevoked: true });
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, APPLE_REVOKE_URL);
    const params = new URLSearchParams(calls[0]?.body);
    assert.equal(params.get("client_id"), "app.fizzbuzz.online");
    assert.equal(params.get("token"), "apple-refresh-token");
    assert.equal(params.get("token_type_hint"), "refresh_token");
    const secret = params.get("client_secret");
    assert.ok(secret);
    const payload = decodeJwt(secret);
    assert.equal(payload.iss, "TEAMID1234");
    assert.equal(payload.sub, "app.fizzbuzz.online");
    assert.equal(payload.aud, "https://appleid.apple.com");
  });

  it("uses the service role to anonymize data and call Auth admin deleteUser", async () => {
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    const store = createSupabaseAccountDeletionStore(
      {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
      },
      async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          authorization: headers.get("Authorization"),
        });
        return new Response("{}", { status: 200 });
      },
    );

    await withServer(
      deletionApp(USER_ID, {
        accountDeletion: { store },
      }),
      async (base) => {
        const response = await fetch(`${base}/api/account`, {
          method: "DELETE",
          headers: authHeader(USER_ID),
        });
        assert.equal(response.status, 200);
      },
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, "https://example.supabase.co/rest/v1/rpc/delete_account_owned_data");
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.authorization, "Bearer service-role-key");
    assert.equal(
      calls[1]?.url,
      `https://example.supabase.co/auth/v1/admin/users/${USER_ID}`,
    );
    assert.equal(calls[1]?.method, "DELETE");
    assert.equal(calls[1]?.authorization, "Bearer service-role-key");
  });
});

describe("GET /privacy and GET /account-deletion", () => {
  it("returns mobile-friendly HTML with required privacy disclosures", async () => {
    await withServer(createHttpApp({ env: {} }), async (base) => {
      const response = await fetch(`${base}/privacy`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/);
      const html = await response.text();
      assert.match(html, /viewport/);
      assert.match(html, /Google, Apple, and email/);
      assert.match(html, /email address/i);
      assert.match(html, /provider ID/);
      assert.match(html, /display name/i);
      assert.match(html, /match stats/i);
      assert.match(html, /match history/i);
      assert.match(html, /Deleted player/);
      assert.match(html, /Reports and blocks/);
      assert.match(html, /voice, video, or free-text chat/);
      assert.match(html, /Settings → Delete Account/);
      assert.match(html, new RegExp(DEFAULT_SUPPORT_EMAIL));
    });
  });

  it("returns account deletion instructions and the configured support email", async () => {
    await withServer(
      createHttpApp({ env: { SUPPORT_EMAIL: "privacy@example.test" } }),
      async (base) => {
        const response = await fetch(`${base}/account-deletion`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /text\/html/);
        const html = await response.text();
        assert.match(html, /viewport/);
        assert.match(html, /Settings/);
        assert.match(html, /Delete Account/);
        assert.match(html, /without the app/);
        assert.match(html, /privacy@example\.test/);
        assert.match(html, /Deleted player/);
        assert.match(html, /voice, video, or free-text chat/);
      },
    );
  });
});
