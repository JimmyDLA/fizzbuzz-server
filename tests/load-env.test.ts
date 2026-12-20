import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadEnv, parseEnv } from "../src/loadEnv";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeEnv(contents: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "fizzbuzz-env-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, ".env");
  await writeFile(filePath, contents, "utf8");
  return filePath;
}

describe(".env loader", () => {
  it("loads keys and ignores comments, blank lines, and an export prefix", async () => {
    const filePath = await writeEnv([
      "# local supabase settings",
      "",
      "SUPABASE_URL=https://example.supabase.co",
      "export SUPABASE_ANON_KEY=\"anon-key\"",
      "  SUPABASE_JWKS_URL='https://example.supabase.co/auth/v1/.well-known/jwks.json'  ",
      "",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = {};
    loadEnv({ path: filePath, env });
    assert.equal(env.SUPABASE_URL, "https://example.supabase.co");
    assert.equal(env.SUPABASE_ANON_KEY, "anon-key");
    assert.equal(env.SUPABASE_JWKS_URL, "https://example.supabase.co/auth/v1/.well-known/jwks.json");
  });

  it("keeps quoted values, including spaces, hashes, and escaped newlines", () => {
    const parsed = parseEnv([
      "SUPABASE_URL=\"https://example.supabase.co?next=1\"",
      "SUPABASE_ANON_KEY='anon key #1'",
      "SUPABASE_SERVICE_ROLE_KEY=\"line\\nbreak\"",
      "NODE_ENV=production # hosted",
    ].join("\n"));
    assert.deepEqual(parsed, [
      ["SUPABASE_URL", "https://example.supabase.co?next=1"],
      ["SUPABASE_ANON_KEY", "anon key #1"],
      ["SUPABASE_SERVICE_ROLE_KEY", "line\nbreak"],
      ["NODE_ENV", "production"],
    ]);
  });

  it("does not overwrite variables that are already set", async () => {
    const filePath = await writeEnv("PORT=2567\nSUPABASE_URL=from-file\n");
    const env: NodeJS.ProcessEnv = { PORT: "9999", SUPABASE_URL: "" };
    loadEnv({ path: filePath, env });
    assert.equal(env.PORT, "9999");
    assert.equal(env.SUPABASE_URL, "");
  });

  it("ignores a missing .env file", () => {
    const env: NodeJS.ProcessEnv = { PORT: "2567" };
    assert.doesNotThrow(() => loadEnv({ path: path.join(tmpdir(), "fizzbuzz-missing.env"), env }));
    assert.deepEqual(env, { PORT: "2567" });
  });

  it("is started only by the server entrypoint, before env is read", async () => {
    const index = await readFile(path.join("src", "index.ts"), "utf8");
    const loadAt = index.indexOf("loadEnv()");
    const envAt = index.indexOf("applyRuntimeEnv(");
    const appAt = index.indexOf("createHttpApp(");
    assert.ok(loadAt >= 0);
    assert.ok(envAt > loadAt);
    assert.ok(appAt > loadAt);

    const testFiles = (await readdir("tests")).filter((name) => name.endsWith(".test.ts"));
    for (const name of testFiles) {
      const source = await readFile(path.join("tests", name), "utf8");
      assert.equal(/from\s+["']\.\.\/src\/index["']/.test(source), false, `${name} must not import the server entrypoint`);
    }
  });
});
