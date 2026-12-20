# Online metrics queries

Ready-to-run PostgreSQL for the Supabase SQL Editor, plus log filters for
queue wait. Table and column names match the migrations in
`supabase/migrations/`:

- `public.matches` from `20261219000001_initial_online_schema.sql`, with
  `ended_early` added by `20261219000003_record_online_match_result.sql`
- `public.match_players` from the same files, with nullable `user_id` and
  surrogate `id` after `20261220000003_account_deletion_anonymize.sql`

Online matches are stored with `mode = 'online'`. Finished matches use
`status = 'completed'` when `ended_early = false`, and `status = 'abandoned'`
when `ended_early = true`. Player early-leave is `match_players.left_early`.
Deleted accounts keep their `match_players` row with `user_id` set to `NULL`,
so player-count queries should count rows, not distinct `user_id` values.

Replace the example timestamps to set a date window. Omit those predicates to
scan every recorded online match.

## 1. Daily online matches

Count recorded online matches per UTC day. The window is optional.

```sql
-- Daily online match counts. Edit the timestamps or drop the WHERE bounds.
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_matches,
  COUNT(*) FILTER (WHERE m.ended_early = false) AS completed_matches,
  COUNT(*) FILTER (WHERE m.ended_early = true) AS ended_early_matches
FROM public.matches AS m
WHERE m.mode = 'online'
  AND m.started_at >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND m.started_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00'
GROUP BY 1
ORDER BY 1;
```

All-time daily counts, with no date window:

```sql
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_matches
FROM public.matches AS m
WHERE m.mode = 'online'
GROUP BY 1
ORDER BY 1;
```

## 2. Average players per online match

`matches.player_count` is written by `record_online_match_result`. Counting
`match_players` rows is equivalent and still works after account deletion
anonymizes `user_id`.

Overall average:

```sql
SELECT
  COUNT(*) AS online_matches,
  ROUND(AVG(m.player_count)::numeric, 2) AS avg_players_per_match
FROM public.matches AS m
WHERE m.mode = 'online'
  AND m.started_at >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND m.started_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00';
```

Daily average:

```sql
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_matches,
  ROUND(AVG(m.player_count)::numeric, 2) AS avg_players_per_match
FROM public.matches AS m
WHERE m.mode = 'online'
  AND m.started_at >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND m.started_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00'
GROUP BY 1
ORDER BY 1;
```

Same daily average from `match_players` row counts:

```sql
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_matches,
  ROUND(AVG(player_rows.player_count)::numeric, 2) AS avg_players_per_match
FROM public.matches AS m
JOIN (
  SELECT match_id, COUNT(*) AS player_count
  FROM public.match_players
  GROUP BY match_id
) AS player_rows
  ON player_rows.match_id = m.id
WHERE m.mode = 'online'
GROUP BY 1
ORDER BY 1;
```

## 3. Completion vs. early-leave rate

### Match-level

A match completed when `ended_early = false` (recorder sets `status = 'completed'`).
A match ended early when `ended_early = true` (recorder sets `status = 'abandoned'`).

```sql
SELECT
  COUNT(*) AS online_matches,
  COUNT(*) FILTER (WHERE m.ended_early = false) AS completed_matches,
  COUNT(*) FILTER (WHERE m.ended_early = true) AS ended_early_matches,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE m.ended_early = false) / NULLIF(COUNT(*), 0),
    2
  ) AS completed_pct,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE m.ended_early = true) / NULLIF(COUNT(*), 0),
    2
  ) AS ended_early_pct
FROM public.matches AS m
WHERE m.mode = 'online'
  AND m.status IN ('completed', 'abandoned')
  AND m.started_at >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND m.started_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00';
```

Daily match-level rates:

```sql
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_matches,
  COUNT(*) FILTER (WHERE m.ended_early = false) AS completed_matches,
  COUNT(*) FILTER (WHERE m.ended_early = true) AS ended_early_matches,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE m.ended_early = true) / NULLIF(COUNT(*), 0),
    2
  ) AS ended_early_pct
FROM public.matches AS m
WHERE m.mode = 'online'
  AND m.status IN ('completed', 'abandoned')
GROUP BY 1
ORDER BY 1;
```

### Player-level

`match_players.left_early` is true when that player left before the podium.
Anonymized rows (`user_id IS NULL`) still keep `left_early`.

```sql
SELECT
  COUNT(*) AS online_player_rows,
  COUNT(*) FILTER (WHERE mp.left_early = false) AS stayed_players,
  COUNT(*) FILTER (WHERE mp.left_early = true) AS left_early_players,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE mp.left_early = false) / NULLIF(COUNT(*), 0),
    2
  ) AS stayed_pct,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE mp.left_early = true) / NULLIF(COUNT(*), 0),
    2
  ) AS left_early_pct
FROM public.match_players AS mp
JOIN public.matches AS m
  ON m.id = mp.match_id
WHERE m.mode = 'online'
  AND m.started_at >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND m.started_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00';
```

Daily player-level early-leave rate:

```sql
SELECT
  (m.started_at AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS online_player_rows,
  COUNT(*) FILTER (WHERE mp.left_early = true) AS left_early_players,
  ROUND(
    100.0 * COUNT(*) FILTER (WHERE mp.left_early = true) / NULLIF(COUNT(*), 0),
    2
  ) AS left_early_pct
FROM public.match_players AS mp
JOIN public.matches AS m
  ON m.id = mp.match_id
WHERE m.mode = 'online'
GROUP BY 1
ORDER BY 1;
```

## 4. Median queue wait (`p50` / `p95` `waitMs`)

Queue wait is not stored in Postgres. Online rooms emit a single-line JSON
`start` event when a waiting lobby becomes a match:

```json
{"ts":"2026-12-20T09:00:00.000Z","event":"start","roomId":"abc123","userId":null,"lobbySize":4,"waitMs":18250,"matchId":"...","playerCount":4}
```

`waitMs` is the time from lobby open (room create, or return to the waiting
lobby after a match) until that start. Filter logs to `event = "start"` and
read `waitMs`.

### Railway log filter

In the Railway service logs, search for the start event:

```
"event":"start"
```

Each matching line is one match start. Copy the filtered lines, or drain them
to a file, then compute percentiles.

### `jq` one-liners

From a log file of mixed stdout (non-JSON party-mode lines are skipped):

```bash
# Extract waitMs values from start events
jq -R 'fromjson? | select(.event == "start") | .waitMs' railway-logs.txt

# p50 waitMs
jq -R -s '
  [split("\n")[] | fromjson? | select(.event == "start") | .waitMs]
  | sort
  | if length == 0 then null else .[(length * 0.50 | floor)] end
' railway-logs.txt

# p95 waitMs
jq -R -s '
  [split("\n")[] | fromjson? | select(.event == "start") | .waitMs]
  | sort
  | if length == 0 then null else .[(length * 0.95 | floor)] end
' railway-logs.txt
```

If the drain already stores one JSON object per row:

```bash
jq -s '
  map(select(.event == "start") | .waitMs)
  | sort
  | { n: length, p50: .[(length * 0.50 | floor)], p95: .[(length * 0.95 | floor)] }
' start-events.json
```

### Log-drain SQL snippet

If JSON logs are loaded into Postgres as `jsonb` (for example a `payload`
column):

```sql
SELECT
  COUNT(*) AS starts,
  percentile_cont(0.50) WITHIN GROUP (ORDER BY (payload->>'waitMs')::integer) AS p50_wait_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY (payload->>'waitMs')::integer) AS p95_wait_ms
FROM public.online_log_drain
WHERE payload->>'event' = 'start'
  AND payload ? 'waitMs'
  AND (payload->>'ts')::timestamptz >= TIMESTAMPTZ '2026-12-01 00:00:00+00'
  AND (payload->>'ts')::timestamptz <  TIMESTAMPTZ '2027-01-01 00:00:00+00';
```

Daily p50 / p95:

```sql
SELECT
  ((payload->>'ts')::timestamptz AT TIME ZONE 'UTC')::date AS day,
  COUNT(*) AS starts,
  percentile_cont(0.50) WITHIN GROUP (ORDER BY (payload->>'waitMs')::integer) AS p50_wait_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY (payload->>'waitMs')::integer) AS p95_wait_ms
FROM public.online_log_drain
WHERE payload->>'event' = 'start'
  AND payload ? 'waitMs'
GROUP BY 1
ORDER BY 1;
```

`public.online_log_drain` is a placeholder name for whatever table a log drain
lands in. The structured game server does not create that table.
