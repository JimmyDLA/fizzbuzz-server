# Supabase schema

Online play stores profiles, friendships, stats, matches, reports, blocks, and bans in Postgres. The first migration is `migrations/20261219000001_initial_online_schema.sql`. Row Level Security is enabled on every table in that file.

`display_name` is indexed with `lower(display_name)` for friend search. Names are **not** unique, so two players can share a display name.

`migrations/20261219000002_display_name_cooldown.sql` adds `display_name_confirmed` and `display_name_updated_at`. Unconfirmed signup names stay 1–32 characters. After onboarding, a confirmed name must be 3–16 characters, and a later rename waits 7 days.

`migrations/20261219000003_record_online_match_result.sql` adds `matches.ended_early`, `match_players.rounds_won`, and `stats.rounds_won`, then creates `record_online_match_result`. The Colyseus server calls that RPC with the service role key after an online podium is sent. Execute is revoked from `public`, `anon`, and `authenticated`.

`migrations/20261220000001_display_name_moderator_reset.sql` lets a service-role moderator reset restore `Player-<shortId>`, clear confirmation, and wipe the rename cooldown. Signed-in players still cannot clear confirmation themselves.

`migrations/20261220000002_reports_blocks_moderation.sql` aligns `reports` with the ON-16 API (`offensive_name` / `cheating` / `harassment` / `other`, nullable `note` capped at 500 characters, index on `(reported_user_id, created_at DESC)`), adds `blocks` with cascade deletes, and keeps the ON-8 `bans` lookup index. Apply this file to the dev Supabase project before merging report/block endpoints. Review steps live in `docs/moderation-runbook.md`.

`migrations/20261220000003_account_deletion_anonymize.sql` keeps shared match history when an account is deleted. `match_players.user_id` becomes nullable with `ON DELETE SET NULL`, a surrogate `id` primary key replaces `(match_id, user_id)`, and `display_name` is snapshotted so a deleted player shows as `Deleted player`. The service-role RPC `delete_account_owned_data` anonymizes those rows and removes the caller's profile, stats, reports sent, blocks, friendships, and bans. Apply this file to the dev Supabase project before merging `DELETE /api/account`.

## Push with the Supabase CLI

1. Install the [Supabase CLI](https://supabase.com/docs/guides/cli).
2. From the repo root, link the remote project (once):

   ```bash
   supabase link --project-ref <project-ref>
   ```

3. Push pending migrations:

   ```bash
   supabase db push
   ```

   The CLI applies files in `supabase/migrations/` that the remote database has not recorded yet.

For a local stack, run `supabase start` and then `supabase db reset` to apply the same migrations.

## Push with Supabase MCP

If the Supabase MCP server is connected to the target project, apply the same SQL with the MCP migration tools (`list_migrations`, then `apply_migration`) using the contents of `migrations/20261219000001_initial_online_schema.sql`. Prefer `supabase db push` when the CLI is available so the remote migration history stays in sync with this folder.

## Server environment

Copy `.env.example` to `.env` and fill in:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_JWKS_URL`
- `ADMIN_API_KEY` (moderator display-name reset)
- `SUPPORT_EMAIL` (optional; shown on `/privacy` and `/account-deletion`)
- `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (optional Apple token revocation on account deletion)

The service role key bypasses RLS and must stay on the server. Clients use the anon key plus the signed-in user's JWT. Account deletion uses the service role to call `delete_account_owned_data` and the Auth admin delete-user API.
