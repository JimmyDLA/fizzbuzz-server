import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const MIGRATION_PATH = path.join("supabase", "migrations", "20261219000001_initial_online_schema.sql");
const DISPLAY_NAME_MIGRATION_PATH = path.join(
  "supabase",
  "migrations",
  "20261219000002_display_name_cooldown.sql",
);
const MATCH_RESULT_MIGRATION_PATH = path.join(
  "supabase",
  "migrations",
  "20261219000003_record_online_match_result.sql",
);
const DISPLAY_NAME_RESET_MIGRATION_PATH = path.join(
  "supabase",
  "migrations",
  "20261220000001_display_name_moderator_reset.sql",
);
const MODERATION_MIGRATION_PATH = path.join(
  "supabase",
  "migrations",
  "20261220000002_reports_blocks_moderation.sql",
);
const ACCOUNT_DELETION_MIGRATION_PATH = path.join(
  "supabase",
  "migrations",
  "20261220000003_account_deletion_anonymize.sql",
);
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

async function readDisplayNameMigration(): Promise<string> {
  return readFile(DISPLAY_NAME_MIGRATION_PATH, "utf8");
}

async function readMatchResultMigration(): Promise<string> {
  return readFile(MATCH_RESULT_MIGRATION_PATH, "utf8");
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

describe("supabase display name cooldown migration", () => {
  it("exists at the versioned path", async () => {
    const sql = await readDisplayNameMigration();
    assert.ok(sql.length > 0);
  });

  it("adds confirmation and cooldown columns on profiles", async () => {
    const sql = await readDisplayNameMigration();
    assert.match(sql, /ADD COLUMN display_name_confirmed boolean NOT NULL DEFAULT false/);
    assert.match(sql, /ADD COLUMN display_name_updated_at timestamptz/);
  });

  it("requires confirmed names to be 3–16 characters without breaking unconfirmed rows", async () => {
    const sql = await readDisplayNameMigration();
    assert.match(sql, /DROP CONSTRAINT profiles_display_name_length/);
    assert.match(sql, /display_name_confirmed[\s\S]*char_length\(display_name\) BETWEEN 3 AND 16/);
    assert.match(sql, /NOT display_name_confirmed[\s\S]*char_length\(btrim\(display_name\)\) BETWEEN 1 AND 32/);
  });

  it("enforces the 7-day rename cooldown with a trigger", async () => {
    const sql = await readDisplayNameMigration();
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.enforce_profile_display_name\(\)/);
    assert.match(sql, /interval '7 days'/);
    assert.match(
      sql,
      /CREATE TRIGGER profiles_enforce_display_name[\s\S]*ON public\.profiles/,
    );
    assert.match(sql, /\(SELECT auth\.uid\(\)\)/);
  });

  it("does not drop profiles RLS or the owner update policy", async () => {
    const sql = await readDisplayNameMigration();
    assert.doesNotMatch(sql, /DISABLE ROW LEVEL SECURITY/);
    assert.doesNotMatch(sql, /DROP POLICY/);
    const initial = await readMigration();
    assert.match(initial, /CREATE POLICY profiles_update_own/);
    assert.match(initial, /FOR UPDATE/);
    assert.match(initial, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.profiles TO authenticated;/);
  });
});

describe("supabase online match result migration", () => {
  it("exists at the versioned path", async () => {
    const sql = await readMatchResultMigration();
    assert.ok(sql.length > 0);
  });

  it("adds ended_early and rounds_won columns if they are missing", async () => {
    const sql = await readMatchResultMigration();
    assert.match(sql, /ALTER TABLE public\.matches[\s\S]*ADD COLUMN IF NOT EXISTS ended_early boolean NOT NULL DEFAULT false/);
    assert.match(sql, /ALTER TABLE public\.match_players[\s\S]*ADD COLUMN IF NOT EXISTS rounds_won integer NOT NULL DEFAULT 0/);
    assert.match(sql, /ALTER TABLE public\.stats[\s\S]*ADD COLUMN IF NOT EXISTS rounds_won integer NOT NULL DEFAULT 0/);
    const initial = await readMigration();
    assert.match(initial, /left_early boolean NOT NULL DEFAULT false/);
  });

  it("creates an idempotent security-definer RPC keyed by match id", async () => {
    const sql = await readMatchResultMigration();
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.record_online_match_result\(/);
    assert.match(sql, /p_match_id uuid/);
    assert.match(sql, /p_room_id text/);
    assert.match(sql, /p_started_at timestamptz/);
    assert.match(sql, /p_ended_at timestamptz/);
    assert.match(sql, /p_rounds_played int/);
    assert.match(sql, /p_ended_early boolean/);
    assert.match(sql, /p_players jsonb/);
    assert.match(sql, /SECURITY DEFINER/);
    assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
    assert.match(sql, /INSERT INTO public\.matches/);
    assert.match(sql, /INSERT INTO public\.match_players/);
    assert.match(sql, /INSERT INTO public\.stats/);
    assert.match(sql, /games_played = public\.stats\.games_played \+ 1/);
    assert.match(sql, /WHEN NOT COALESCE\(p_ended_early, false\)/);
    assert.match(sql, /player_placement = 1/);
    assert.match(sql, /NOT player_left_early/);
  });

  it("restricts RPC execute to service_role", async () => {
    const sql = await readMatchResultMigration();
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.record_online_match_result\(uuid, text, timestamptz, timestamptz, int, boolean, jsonb\) FROM PUBLIC;/,
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.record_online_match_result\(uuid, text, timestamptz, timestamptz, int, boolean, jsonb\) FROM anon;/,
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.record_online_match_result\(uuid, text, timestamptz, timestamptz, int, boolean, jsonb\) FROM authenticated;/,
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.record_online_match_result\(uuid, text, timestamptz, timestamptz, int, boolean, jsonb\) TO service_role;/,
    );
  });
});

describe("supabase display name moderator reset migration", () => {
  it("lets a service-role reset clear confirmation and the cooldown", async () => {
    const sql = await readFile(DISPLAY_NAME_RESET_MIGRATION_PATH, "utf8");
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.enforce_profile_display_name\(\)/);
    assert.match(sql, /actor IS NULL AND NEW\.display_name_confirmed IS FALSE/);
    assert.match(sql, /display name confirmation cannot be cleared/);
    assert.match(sql, /\(SELECT auth\.uid\(\)\)/);
  });
});

describe("supabase reports, blocks, and bans moderation migration", () => {
  it("exists at the versioned path", async () => {
    const sql = await readFile(MODERATION_MIGRATION_PATH, "utf8");
    assert.ok(sql.length > 0);
  });

  it("aligns reports with ON-16 reasons, note, and the 24h lookup index", async () => {
    const sql = await readFile(MODERATION_MIGRATION_PATH, "utf8");
    assert.match(sql, /ADD COLUMN IF NOT EXISTS note text/);
    assert.match(
      sql,
      /CHECK \(reason IN \('offensive_name', 'cheating', 'harassment', 'other'\)\)/,
    );
    assert.match(sql, /char_length\(note\) <= 500/);
    assert.match(
      sql,
      /CREATE INDEX IF NOT EXISTS reports_reported_user_created_idx[\s\S]*reported_user_id, created_at DESC/,
    );
    const initial = await readMigration();
    assert.match(initial, /reporter_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
    assert.match(initial, /reported_user_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
  });

  it("creates blocks with uniqueness, no-self check, and cascade deletes", async () => {
    const sql = await readFile(MODERATION_MIGRATION_PATH, "utf8");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.blocks/);
    assert.match(sql, /blocker_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
    assert.match(sql, /blocked_user_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
    assert.match(sql, /CONSTRAINT blocks_no_self CHECK \(blocker_id <> blocked_user_id\)/);
    assert.match(sql, /PRIMARY KEY \(blocker_id, blocked_user_id\)/);
    assert.match(sql, /ALTER TABLE public\.blocks ENABLE ROW LEVEL SECURITY/);
    assert.match(sql, /\(SELECT auth\.uid\(\)\)/);
  });

  it("keeps the ON-8 bans lookup index", async () => {
    const sql = await readFile(MODERATION_MIGRATION_PATH, "utf8");
    assert.match(sql, /CREATE INDEX IF NOT EXISTS bans_active_user_expires_idx/);
    const initial = await readMigration();
    assert.match(initial, /CREATE TABLE public\.bans/);
    assert.match(initial, /user_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
    assert.match(initial, /reason text NOT NULL/);
    assert.match(initial, /expires_at timestamptz/);
  });
});

describe("supabase account deletion anonymize migration", () => {
  it("exists at the versioned path", async () => {
    const sql = await readFile(ACCOUNT_DELETION_MIGRATION_PATH, "utf8");
    assert.ok(sql.length > 0);
  });

  it("makes match_players.user_id nullable with ON DELETE SET NULL", async () => {
    const sql = await readFile(ACCOUNT_DELETION_MIGRATION_PATH, "utf8");
    assert.match(sql, /ALTER COLUMN user_id DROP NOT NULL/);
    assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES public\.profiles \(user_id\) ON DELETE SET NULL/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS display_name text/);
    assert.match(sql, /PRIMARY KEY \(id\)/);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX IF NOT EXISTS match_players_match_user_uidx[\s\S]*WHERE user_id IS NOT NULL/,
    );
    const initial = await readMigration();
    assert.match(initial, /user_id uuid NOT NULL REFERENCES public\.profiles \(user_id\) ON DELETE CASCADE/);
    assert.match(initial, /winner_user_id uuid REFERENCES public\.profiles \(user_id\) ON DELETE SET NULL/);
  });

  it("anonymizes shared match history and deletes owned rows in a service-role RPC", async () => {
    const sql = await readFile(ACCOUNT_DELETION_MIGRATION_PATH, "utf8");
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.delete_account_owned_data\(p_user_id uuid\)/);
    assert.match(sql, /display_name = 'Deleted player'/);
    assert.match(sql, /DELETE FROM public\.reports[\s\S]*reporter_id = p_user_id/);
    assert.match(sql, /DELETE FROM public\.blocks/);
    assert.match(sql, /DELETE FROM public\.stats/);
    assert.match(sql, /DELETE FROM public\.profiles/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.delete_account_owned_data\(uuid\) TO service_role;/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.delete_account_owned_data\(uuid\) FROM authenticated;/);
    assert.match(sql, /CREATE TRIGGER profiles_anonymize_match_history/);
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
      "ADMIN_API_KEY",
      "SUPPORT_EMAIL",
      "APPLE_CLIENT_ID",
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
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
