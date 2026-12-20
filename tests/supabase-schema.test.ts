import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const MIGRATION_PATH = path.join("supabase", "migrations", "20261219000001_initial_online_schema.sql");
const ENV_EXAMPLE_PATH = ".env.example";

const TABLES = [
  "profiles",
  "friendships",
  "stats",
  "matches",
  "match_players",
  "reports",
  "bans",
] as const;

const CLIENT_WRITE_LOCKED_TABLES = ["stats", "matches", "match_players", "bans"] as const;

async function readMigration(): Promise<string> {
  return readFile(MIGRATION_PATH, "utf8");
}

function policiesFor(sql: string, table: string): string[] {
  const pattern = new RegExp(
    String.raw`CREATE POLICY\s+\S+\s+ON public\.${table}\b[\s\S]*?;`,
    "gi",
  );
  return sql.match(pattern) ?? [];
}

function policyCommands(policies: string[]): string[] {
  return policies.map((policy) => {
    const match = policy.match(/\bFOR\s+(SELECT|INSERT|UPDATE|DELETE)\b/i);
    return match ? match[1].toUpperCase() : "";
  });
}

describe("supabase online schema migration", () => {
  it("exists at the versioned path", async () => {
    const sql = await readMigration();
    assert.ok(sql.length > 0);
  });

  it("defines all 7 tables", async () => {
    const sql = await readMigration();
    for (const table of TABLES) {
      assert.match(sql, new RegExp(String.raw`CREATE TABLE public\.${table}\b`));
    }
  });

  it("enables RLS on all 7 tables", async () => {
    const sql = await readMigration();
    for (const table of TABLES) {
      assert.match(
        sql,
        new RegExp(String.raw`ALTER TABLE public\.${table} ENABLE ROW LEVEL SECURITY;`),
      );
    }
  });

  it("defines policies using (SELECT auth.uid())", async () => {
    const sql = await readMigration();
    const policies = sql.match(/CREATE POLICY[\s\S]*?;/gi) ?? [];
    assert.ok(policies.length > 0, "expected at least one RLS policy");

    const policiesNeedingUid = policies.filter((policy) => {
      const onMatch = policy.match(/ON public\.(\w+)/i);
      const table = onMatch?.[1];
      // Broad authenticated reads do not need auth.uid() in the policy body.
      return table !== "stats" && !(table === "profiles" && /\bFOR SELECT\b/i.test(policy));
    });

    assert.ok(policiesNeedingUid.length > 0);
    for (const policy of policiesNeedingUid) {
      assert.match(
        policy,
        /\(SELECT auth\.uid\(\)\)/,
        `policy must use (SELECT auth.uid()): ${policy.slice(0, 80)}`,
      );
    }

    assert.match(sql, /\(SELECT auth\.uid\(\)\)/);
    const withoutComments = sql.replace(/--.*$/gm, "");
    assert.doesNotMatch(
      withoutComments.replace(/\(SELECT auth\.uid\(\)\)/g, ""),
      /auth\.uid\(\)/,
      "auth.uid() should appear only as (SELECT auth.uid())",
    );
  });

  it("restricts client writes on stats, matches, match_players, and bans", async () => {
    const sql = await readMigration();
    for (const table of CLIENT_WRITE_LOCKED_TABLES) {
      const commands = policyCommands(policiesFor(sql, table));
      assert.ok(commands.includes("SELECT"), `${table} should allow participant/owner SELECT`);
      for (const command of commands) {
        assert.equal(
          command,
          "SELECT",
          `${table} must not define client ${command} policies`,
        );
      }
      assert.match(sql, new RegExp(String.raw`GRANT SELECT ON TABLE public\.${table} TO authenticated;`));
      assert.doesNotMatch(
        sql,
        new RegExp(String.raw`GRANT SELECT, INSERT[^;]* ON TABLE public\.${table} TO authenticated;`),
      );
    }
  });

  it("enforces requester_id <> addressee_id and canonical uniqueness on friendships", async () => {
    const sql = await readMigration();
    assert.match(sql, /CHECK \(requester_id <> addressee_id\)/);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX friendships_canonical_pair_uidx[\s\S]*LEAST\(requester_id, addressee_id\)[\s\S]*GREATEST\(requester_id, addressee_id\)/,
    );
  });

  it("keeps display_name searchable without requiring uniqueness", async () => {
    const sql = await readMigration();
    assert.match(sql, /CREATE INDEX profiles_display_name_lower_idx[\s\S]*lower\(display_name\)/);
    assert.doesNotMatch(sql, /UNIQUE[^\n]*display_name/i);
    assert.match(sql, /char_length\(btrim\(display_name\)\) BETWEEN 1 AND 32/);
  });

  it("attaches set_updated_at to profiles, friendships, and stats", async () => {
    const sql = await readMigration();
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.set_updated_at\(\)/);
    for (const table of ["profiles", "friendships", "stats"]) {
      assert.match(
        sql,
        new RegExp(String.raw`CREATE TRIGGER ${table}_set_updated_at[\s\S]*ON public\.${table}`),
      );
    }
  });
});

describe(".env.example supabase keys", () => {
  it("includes empty Supabase keys without dropping existing vars", async () => {
    const example = await readFile(ENV_EXAMPLE_PATH, "utf8");
    for (const key of [
      "SUPABASE_URL",
      "SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_JWKS_URL",
    ]) {
      assert.match(example, new RegExp(String.raw`^${key}=$`, "m"));
    }
    for (const key of [
      "PORT",
      "NODE_ENV",
      "SHUTDOWN_GRACE_MS",
    ]) {
      assert.match(example, new RegExp(String.raw`^${key}=`, "m"));
    }
    for (const key of [
      "AUTH_TOKEN_SECRET",
      "AUTH_DATA_FILE",
      "GOOGLE_CLIENT_IDS",
      "APPLE_CLIENT_IDS",
      "AUTH_RESET_URL_BASE",
      "AUTH_EMAIL_FROM",
      "AUTH_EMAIL_WEBHOOK_URL",
      "AUTH_EMAIL_WEBHOOK_SECRET",
      "SMTP_HOST",
      "SMTP_PORT",
      "SMTP_SECURE",
      "SMTP_USER",
      "SMTP_PASS",
      "SMTP_FROM",
    ]) {
      assert.doesNotMatch(example, new RegExp(String.raw`^${key}=`, "m"));
    }
  });
});
