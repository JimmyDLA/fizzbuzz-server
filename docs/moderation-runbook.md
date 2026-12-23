# Moderation runbook

Online reports, blocks, and bans live in Supabase. The Colyseus server writes
them with the service role key. Players never send a reporter or blocker id;
the server reads that from the verified JWT.

Apply `supabase/migrations/20261220000002_reports_blocks_moderation.sql` to the
dev Supabase project before merging ON-16.

## Who reviews

The project owner, or a designated moderator with Supabase dashboard access,
reviews open reports. Target SLA: **24 hours** from `created_at`.

## How reports are stored

`public.reports` columns used by the game server:

| Column | Meaning |
| --- | --- |
| `reporter_id` | Signed-in player who filed the report |
| `reported_user_id` | Player being reported |
| `match_id` | Optional match UUID |
| `reason` | `offensive_name`, `cheating`, `harassment`, or `other` |
| `note` | Optional free text, trimmed and capped at 500 characters |
| `status` | `open`, `reviewed`, `actioned`, or `dismissed` |
| `created_at` | Insert time |

`POST /api/online/reports` inserts a row with `status = 'open'`. Clients cannot
insert reports directly, so the in-memory rate limit (5 / 10 minutes and
20 / 24 hours per reporter by default) cannot be bypassed with the anon key.

Useful queries:

```sql
-- Open queue, oldest first
SELECT id, reporter_id, reported_user_id, match_id, reason, note, created_at
FROM public.reports
WHERE status = 'open'
ORDER BY created_at ASC;

-- Distinct reporters against one player in the last 24 hours
SELECT reported_user_id, count(DISTINCT reporter_id) AS reporters
FROM public.reports
WHERE created_at >= now() - interval '24 hours'
GROUP BY reported_user_id
HAVING count(DISTINCT reporter_id) >= 3
ORDER BY reporters DESC;

-- History for one player (uses reports_reported_user_created_idx)
SELECT *
FROM public.reports
WHERE reported_user_id = '<user-uuid>'
ORDER BY created_at DESC;
```

After review, set `status` to `reviewed`, `actioned`, or `dismissed`.

## Automatic 1-hour cooldown

After each successful report the server counts **distinct** `reporter_id`
values for that `reported_user_id` in the last 24 hours. Three or more distinct
reporters put the reported player on a **1-hour cooldown**:

- `OnlineRoom.onAuth` rejects joins with `REPORT_COOLDOWN`
- The matchmake error string includes `cooldownUntil` and `retryAfterSec`
- The cooldown is held in process memory and expires on its own

The cooldown is a holding action pending review. It is not a ban. A process
restart clears in-memory cooldowns; re-check the 24-hour reporter count if a
player rejoins immediately after a deploy.

## Blocks

`public.blocks` stores `(blocker_id, blocked_user_id, created_at)` with a
uniqueness constraint and `blocker_id <> blocked_user_id`. Both foreign keys
cascade when a profile is deleted.

Players manage their own list through:

- `GET /api/online/blocks` → `{ blockedUserIds }`
- `POST /api/online/blocks` `{ blockedUserId }`
- `DELETE /api/online/blocks/:blockedUserId`

Matchmaking is best-effort: `joinOrCreate("online")` prefers an open room that
does not contain someone the joining player blocked or who blocked them, and
creates a new room when every open room conflicts. If block data cannot be
loaded, default 3–12 player matchmaking still runs.

## Manual bans (`bans`, ON-8)

`public.bans` is unchanged from the initial online schema:

- `user_id`, `reason`, optional `expires_at`, optional `revoked_at`
- `OnlineRoom.onAuth` loads active rows through the ON-8 cache (30s TTL)
- Active means `revoked_at IS NULL` and (`expires_at IS NULL` or `expires_at` in the future)
- Join failures use `USER_BANNED`

Issue a ban with the service role (SQL editor or a trusted admin script):

```sql
INSERT INTO public.bans (user_id, reason, banned_by, expires_at)
VALUES (
  '<user-uuid>',
  'harassment after review',
  'moderator',
  NULL  -- NULL = permanent; otherwise a timestamptz expiry
);
```

Expire or lift a ban:

```sql
-- Timed ban: set expires_at in the past, or wait until it passes
UPDATE public.bans
SET expires_at = now()
WHERE user_id = '<user-uuid>'
  AND revoked_at IS NULL;

-- Immediate lift
UPDATE public.bans
SET revoked_at = now()
WHERE user_id = '<user-uuid>'
  AND revoked_at IS NULL;
```

The join cache can serve a stale ban for up to 30 seconds after a lift.

## Account deletion (ON-17)

Deleting `auth.users` cascades to `profiles`. Reports filed by that player
(`reporter_id`) and every `blocks` row that names them as `blocker_id` or
`blocked_user_id` cascade with the profile. `bans.user_id` also cascades.
