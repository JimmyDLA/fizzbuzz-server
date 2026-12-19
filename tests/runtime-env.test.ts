import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { isDevToolsEnabled } from "../src/rooms/LobbyRoom";
import { applyRuntimeEnv, readPort, readShutdownGraceMs } from "../src/runtimeEnv";

describe("production runtime env", () => {
  it("defaults PORT to 2567 and reads PORT from the environment", () => {
    assert.equal(readPort({}), 2567);
    assert.equal(readPort({ PORT: "3999" }), 3999);
    assert.equal(readPort({ PORT: "nope" }), 2567);
  });

  it("defaults ALLOW_DEV_TOOLS only in development, never in production", () => {
    const development: NodeJS.ProcessEnv = { NODE_ENV: "development" };
    applyRuntimeEnv(development);
    assert.equal(development.ALLOW_DEV_TOOLS, "1");
    assert.equal(isDevToolsEnabled(development), true);

    const production: NodeJS.ProcessEnv = { NODE_ENV: "production" };
    applyRuntimeEnv(production);
    assert.equal(production.ALLOW_DEV_TOOLS, undefined);
    assert.equal(isDevToolsEnabled(production), false);

    const productionForced: NodeJS.ProcessEnv = { NODE_ENV: "production", ALLOW_DEV_TOOLS: "1" };
    applyRuntimeEnv(productionForced);
    assert.equal(productionForced.ALLOW_DEV_TOOLS, "1");
    assert.equal(isDevToolsEnabled(productionForced), false);
  });

  it("does not override an explicit ALLOW_DEV_TOOLS value in development", () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "development", ALLOW_DEV_TOOLS: "0" };
    applyRuntimeEnv(env);
    assert.equal(env.ALLOW_DEV_TOOLS, "0");
    assert.equal(isDevToolsEnabled(env), false);
  });

  it("treats a missing NODE_ENV as local development", () => {
    const env: NodeJS.ProcessEnv = {};
    const runtime = applyRuntimeEnv(env);
    assert.equal(runtime.nodeEnv, "development");
    assert.equal(env.ALLOW_DEV_TOOLS, "1");
    assert.equal(runtime.port, 2567);
  });

  it("reads SHUTDOWN_GRACE_MS, defaulting to 3000 except in tests", () => {
    assert.equal(readShutdownGraceMs({ NODE_ENV: "production" }), 3000);
    assert.equal(readShutdownGraceMs({ NODE_ENV: "development" }), 3000);
    assert.equal(readShutdownGraceMs({ NODE_ENV: "test" }), 0);
    assert.equal(readShutdownGraceMs({ NODE_ENV: "production", SHUTDOWN_GRACE_MS: "1500" }), 1500);
    assert.equal(readShutdownGraceMs({ NODE_ENV: "production", SHUTDOWN_GRACE_MS: "0" }), 0);
    assert.equal(readShutdownGraceMs({ NODE_ENV: "production", SHUTDOWN_GRACE_MS: "nope" }), 3000);
  });

  it("keeps the server entrypoint loading .env before runtime defaults", async () => {
    const index = await readFile(path.join("src", "index.ts"), "utf8");
    const loadAt = index.indexOf("loadEnv()");
    const runtimeAt = index.indexOf("applyRuntimeEnv(");
    assert.ok(loadAt >= 0);
    assert.ok(runtimeAt > loadAt);
    assert.match(index, /gracefullyShutdown:\s*false/);
  });
});
