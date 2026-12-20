import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ONLINE_AUTH_SIGN_IN_MESSAGE,
  OnlineAuthError,
  OnlineAuthErrorCode,
  verifyOnlineJoinAuth,
} from "../src/online/onlineAuth";
import {
  isOnlineTestToken,
  signOnlineTestToken,
} from "../src/online/onlineTestAuth";
import { OnlineRoom } from "../src/rooms/OnlineRoom";
import type { Client } from "@colyseus/core";

const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DISPLAY_NAME = "TestAda";

async function expectAuthError(
  run: () => Promise<unknown>,
  code: OnlineAuthErrorCode,
): Promise<OnlineAuthError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof OnlineAuthError, `expected OnlineAuthError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected OnlineAuthError ${code}`);
}

describe("online test-token auth", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it("accepts a test-signed token only when NODE_ENV is test", async () => {
    process.env.NODE_ENV = "test";
    const token = await signOnlineTestToken({ userId: USER_ID, displayName: DISPLAY_NAME });
    assert.equal(isOnlineTestToken(token), true);
    const auth = await verifyOnlineJoinAuth(
      { options: { accessToken: token, name: "Imposter", userId: "spoof" } },
      { env: { NODE_ENV: "test" } },
    );
    assert.deepEqual(auth, { userId: USER_ID, displayName: DISPLAY_NAME });
  });

  it("rejects test-signed tokens when NODE_ENV is production, development, or unset", async () => {
    const token = await signOnlineTestToken({ userId: USER_ID, displayName: DISPLAY_NAME });
    for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "development" }, {}]) {
      await expectAuthError(
        () => verifyOnlineJoinAuth({ token }, { env }),
        OnlineAuthErrorCode.AUTH_INVALID,
      );
    }
  });

  it("rejects test-signed tokens in a child process whose NODE_ENV is not test", async () => {
    const token = await signOnlineTestToken({ userId: USER_ID, displayName: DISPLAY_NAME });
    const script = `
      const { verifyOnlineJoinAuth, OnlineAuthError } = require(${JSON.stringify(path.join(__dirname, "../src/online/onlineAuth.ts"))});
      verifyOnlineJoinAuth({ token: process.env.TEST_TOKEN }).then(
        () => { console.log("ACCEPTED"); process.exit(2); },
        (error) => {
          if (error instanceof OnlineAuthError) {
            console.log(error.code);
            process.exit(0);
          }
          console.error(error);
          process.exit(1);
        },
      );
    `;
    for (const nodeEnv of ["production", "development", ""]) {
      const result = spawnSync(
        process.execPath,
        ["-r", "ts-node/register", "-e", script],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_ENV: nodeEnv,
            TEST_TOKEN: token,
            TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: "commonjs" }),
          },
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, new RegExp(OnlineAuthErrorCode.AUTH_INVALID));
    }
  });

  it("lets OnlineRoom onAuth accept a test token in NODE_ENV=test and ignore spoofed options", async () => {
    process.env.NODE_ENV = "test";
    const token = await signOnlineTestToken({ userId: USER_ID, displayName: DISPLAY_NAME });
    const room = new OnlineRoom();
    const auth = await room.onAuth(
      { sessionId: "seat-1" } as Client,
      { accessToken: token, name: "Spoof", userId: "spoof-id" },
      { headers: new Headers() },
    );
    assert.deepEqual(auth, { userId: USER_ID, displayName: DISPLAY_NAME });
  });

  it("rejects a disallowed display name carried by a test token", async () => {
    process.env.NODE_ENV = "test";
    const token = await signOnlineTestToken({ userId: USER_ID, displayName: "f.u.c.k" });
    const error = await expectAuthError(
      () => verifyOnlineJoinAuth({ token }, { env: { NODE_ENV: "test" } }),
      OnlineAuthErrorCode.DISPLAY_NAME_NOT_ALLOWED,
    );
    assert.equal(error.status, 403);
    assert.notEqual(error.message, ONLINE_AUTH_SIGN_IN_MESSAGE);
  });
});
