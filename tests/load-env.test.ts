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
      "# local auth settings",
      "",
      "GOOGLE_CLIENT_IDS=ios-client,android-client",
      "export APPLE_CLIENT_IDS=\"com.fizzbuzz.app\"",
      "  AUTH_EMAIL_FROM='noreply@example.com'  ",
      "",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = {};
    loadEnv({ path: filePath, env });
    assert.equal(env.GOOGLE_CLIENT_IDS, "ios-client,android-client");
    assert.equal(env.APPLE_CLIENT_IDS, "com.fizzbuzz.app");
    assert.equal(env.AUTH_EMAIL_FROM, "noreply@example.com");
  });

  it("keeps quoted values, including spaces, hashes, and escaped newlines", () => {
    const parsed = parseEnv([
      "AUTH_RESET_URL_BASE=\"fizzbuzz://reset-password?next=1\"",
      "SMTP_PASS='p@ss word #1'",
      "AUTH_TOKEN_SECRET=\"line\\nbreak\"",
      "SMTP_HOST=smtp.example.com # office relay",
    ].join("\n"));
    assert.deepEqual(parsed, [
      ["AUTH_RESET_URL_BASE", "fizzbuzz://reset-password?next=1"],
      ["SMTP_PASS", "p@ss word #1"],
      ["AUTH_TOKEN_SECRET", "line\nbreak"],
      ["SMTP_HOST", "smtp.example.com"],
    ]);
  });

  it("does not overwrite variables that are already set", async () => {
    const filePath = await writeEnv("PORT=2567\nAUTH_TOKEN_SECRET=from-file\n");
    const env: NodeJS.ProcessEnv = { PORT: "9999", AUTH_TOKEN_SECRET: "" };
    loadEnv({ path: filePath, env });
    assert.equal(env.PORT, "9999");
    assert.equal(env.AUTH_TOKEN_SECRET, "");
  });

  it("ignores a missing .env file", () => {
    const env: NodeJS.ProcessEnv = { PORT: "2567" };
    assert.doesNotThrow(() => loadEnv({ path: path.join(tmpdir(), "fizzbuzz-missing.env"), env }));
    assert.deepEqual(env, { PORT: "2567" });
  });

  it("is started only by the server entrypoint, before env is read", async () => {
    const index = await readFile(path.join("src", "index.ts"), "utf8");
    const loadAt = index.indexOf("loadEnv()");
    const envAt = index.indexOf("process.env.NODE_ENV");
    const appAt = index.indexOf("createHttpApp()");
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
