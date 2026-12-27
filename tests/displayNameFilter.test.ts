import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createHttpApp } from "../src/httpApp";
import {
  DISPLAY_NAME_NOT_ALLOWED_MESSAGE,
  isDisplayNameAllowed,
  moderateDisplayName,
} from "../src/online/displayNameFilter";
import { setDisplayNameModerationHook, validateDisplayName } from "../src/online/displayName";
import {
  formatFallbackDisplayName,
  forceResetDisplayName,
} from "../src/online/displayNameAdmin";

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

function assertFriendlyRejection(message: string, bannedWord: string): void {
  assert.equal(message, DISPLAY_NAME_NOT_ALLOWED_MESSAGE);
  assert.equal(message.toLowerCase().includes(bannedWord.toLowerCase()), false);
}

describe("display name filter", () => {
  it("allows clean names and innocent substring edge cases", async () => {
    for (const name of [
      "Classic",
      "Grape",
      "Cocktail",
      "Player 1",
      "Assassin",
      "Butter",
      "Scunthorpe",
      "Ada Lovelace",
      "Jean-Luc",
    ]) {
      assert.equal(isDisplayNameAllowed(name), true, name);
      const result = await validateDisplayName(name);
      assert.equal(result.valid, true, name);
    }
  });

  it("rejects profanity and slurs with not_allowed and a friendly message", async () => {
    for (const name of ["fuck", "Shit", "bitch", "puta", "mierda", "nigger"]) {
      const decision = moderateDisplayName(name);
      assert.equal(decision.allowed, false, name);
      assertFriendlyRejection(decision.reason ?? "", name);

      const result = await validateDisplayName(name);
      assert.equal(result.valid, false, name);
      if (!result.valid) {
        assert.equal(result.code, "not_allowed");
        assertFriendlyRejection(result.message, name);
      }
    }
  });

  it("catches spacing, punctuation, leetspeak, repeats, invisibles, and lookalikes", async () => {
    const evasions: Array<{ name: string; banned: string }> = [
      { name: "f u c k", banned: "fuck" },
      { name: "f.u.c.k", banned: "fuck" },
      { name: "s_h_i_t", banned: "shit" },
      { name: "f0ck", banned: "fuck" },
      { name: "sh1t", banned: "shit" },
      { name: "b1tch", banned: "bitch" },
      { name: "fuuuuuck", banned: "fuck" },
      { name: "fu\u200Bck", banned: "fuck" },
      { name: "fu\u200Cck", banned: "fuck" },
      { name: "fu\uFEFFck", banned: "fuck" },
      { name: "fuсk", banned: "fuck" }, // Cyrillic es
      { name: "ѕhit", banned: "shit" }, // Cyrillic dze
    ];

    for (const { name, banned } of evasions) {
      const result = await validateDisplayName(name);
      assert.equal(result.valid, false, JSON.stringify(name));
      if (!result.valid) {
        assert.equal(result.code, "not_allowed", JSON.stringify(name));
        assertFriendlyRejection(result.message, banned);
      }
    }
  });

  it("returns not_allowed from POST /api/display-name/validate without echoing the word", async () => {
    await withServer(createHttpApp(), async (base) => {
      const response = await fetch(`${base}/api/display-name/validate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "f.u.c.k" }),
      });
      const body = (await response.json()) as { valid: boolean; code?: string; message?: string };
      assert.equal(response.status, 200);
      assert.equal(body.valid, false);
      assert.equal(body.code, "not_allowed");
      assertFriendlyRejection(body.message ?? "", "fuck");
    });
  });
});

describe("moderator display name reset helpers", () => {
  it("formats Player-<shortId> from the user id", () => {
    assert.equal(
      formatFallbackDisplayName("11111111-1111-4111-8111-111111111111"),
      "Player-11111111",
    );
    assert.equal(formatFallbackDisplayName("ABCDEF12-3456-4789-8abc-def012345678"), "Player-abcdef12");
  });

  it("resets confirmation and cooldown through the injected updater", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const result = await forceResetDisplayName(userId, {
      updateProfile: async (id, patch) => {
        assert.equal(id, userId);
        assert.equal(patch.displayName, "Player-11111111");
        assert.equal(patch.displayNameConfirmed, false);
        assert.equal(patch.displayNameUpdatedAt, null);
        return {
          userId: id,
          displayName: patch.displayName,
          displayNameConfirmed: false,
          displayNameUpdatedAt: null,
        };
      },
    });
    assert.deepEqual(result, {
      userId,
      displayName: "Player-11111111",
      displayNameConfirmed: false,
      displayNameUpdatedAt: null,
    });
  });

  it("PATCHes public.profiles with the service role key", async () => {
    const userId = "22222222-2222-4222-8222-222222222222";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return Response.json([
        {
          user_id: userId,
          display_name: "Player-22222222",
          display_name_confirmed: false,
          display_name_updated_at: null,
        },
      ]);
    };

    const result = await forceResetDisplayName(userId, {
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
      },
      fetchImpl,
    });

    assert.equal(result.displayName, "Player-22222222");
    assert.equal(result.displayNameConfirmed, false);
    assert.equal(result.displayNameUpdatedAt, null);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rest\/v1\/profiles\?user_id=eq\./);
    assert.equal(calls[0].init?.method, "PATCH");
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer service-role-test-key");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      display_name: "Player-22222222",
      display_name_confirmed: false,
      display_name_updated_at: null,
    });
  });
});

describe("POST /api/admin/display-names/reset", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  it("rejects missing or wrong admin credentials", async () => {
    await withServer(
      createHttpApp({
        env: { ADMIN_API_KEY: "admin-secret" },
        displayNameAdmin: {
          updateProfile: async () => {
            throw new Error("should not reset");
          },
        },
      }),
      async (base) => {
        const missing = await fetch(`${base}/api/admin/display-names/reset`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId }),
        });
        assert.equal(missing.status, 401);

        const wrong = await fetch(`${base}/api/admin/display-names/reset`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer nope",
          },
          body: JSON.stringify({ userId }),
        });
        assert.equal(wrong.status, 401);
      },
    );
  });

  it("stays locked when ADMIN_API_KEY is unset", async () => {
    await withServer(createHttpApp({ env: {} }), async (base) => {
      const response = await fetch(`${base}/api/admin/display-names/reset`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer anything",
        },
        body: JSON.stringify({ userId }),
      });
      assert.equal(response.status, 503);
    });
  });

  it("force-resets a profile when the admin key matches", async () => {
    await withServer(
      createHttpApp({
        env: { ADMIN_API_KEY: "admin-secret" },
        displayNameAdmin: {
          updateProfile: async (id, patch) => ({
            userId: id,
            displayName: patch.displayName,
            displayNameConfirmed: false,
            displayNameUpdatedAt: null,
          }),
        },
      }),
      async (base) => {
        const response = await fetch(`${base}/api/admin/display-names/reset`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer admin-secret",
          },
          body: JSON.stringify({ userId }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          userId,
          displayName: "Player-11111111",
          displayNameConfirmed: false,
          displayNameUpdatedAt: null,
        });
      },
    );
  });
});
