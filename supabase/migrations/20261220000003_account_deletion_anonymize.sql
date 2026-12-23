-- ON-17: keep shared match history when an account is deleted.
-- match_players.user_id becomes nullable with ON DELETE SET NULL so other
-- players keep their rows. A surrogate primary key replaces (match_id, user_id)
-- because two deleted players in the same match would otherwise collide on NULL.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- match_players: snapshot name, surrogate key, nullable user_id
-- ---------------------------------------------------------------------------

ALTER TABLE public.match_players
  ADD COLUMN IF NOT EXISTS display_name text;

ALTER TABLE public.match_players
  ADD COLUMN IF NOT EXISTS id uuid;

UPDATE public.match_players
SET id = gen_random_uuid()
WHERE id IS NULL;

ALTER TABLE public.match_players
  ALTER COLUMN id SET DEFAULT gen_random_uuid();

ALTER TABLE public.match_players
  ALTER COLUMN id SET NOT NULL;

DO $$
DECLARE
  pk_cols text;
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY x.n)
  INTO pk_cols
  FROM pg_constraint c
  JOIN unnest(c.conkey) WITH ORDINALITY AS x(attnum, n) ON true
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = x.attnum
  WHERE c.conrelid = 'public.match_players'::regclass
    AND c.contype = 'p';

  IF pk_cols IS DISTINCT FROM 'id' THEN
    ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_pkey;
    ALTER TABLE public.match_players
      ADD CONSTRAINT match_players_pkey PRIMARY KEY (id);
  END IF;
END $$;

ALTER TABLE public.match_players
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.match_players
  DROP CONSTRAINT IF EXISTS match_players_user_id_fkey;

ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES public.profiles (user_id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS match_players_match_user_uidx
  ON public.match_players (match_id, user_id)
  WHERE user_id IS NOT NULL;

COMMENT ON COLUMN public.match_players.display_name IS
  'Display name snapshotted at match end. Set to ''Deleted player'' when the account is deleted.';
COMMENT ON COLUMN public.match_players.user_id IS
  'Signed-in player. NULL after that account is deleted so co-players keep the match row.';

-- Backfill names for rows recorded before this migration.
UPDATE public.match_players mp
SET display_name = p.display_name
FROM public.profiles p
WHERE mp.user_id = p.user_id
  AND (mp.display_name IS NULL OR btrim(mp.display_name) = '');

UPDATE public.match_players
SET display_name = 'Deleted player'
WHERE user_id IS NULL
  AND (display_name IS NULL OR btrim(display_name) = '');

-- ---------------------------------------------------------------------------
-- Snapshot display_name when recording a finished online match
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_online_match_result(
  p_match_id uuid,
  p_room_id text,
  p_started_at timestamptz,
  p_ended_at timestamptz,
  p_rounds_played int,
  p_ended_early boolean,
  p_players jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  inserted_id uuid;
  player_count integer;
  winner uuid;
  player jsonb;
  player_user_id uuid;
  player_placement integer;
  player_score integer;
  player_rounds_won integer;
  player_left_early boolean;
  player_display_name text;
  win_increment integer;
BEGIN
  IF p_match_id IS NULL THEN
    RAISE EXCEPTION 'p_match_id is required';
  END IF;
  IF p_players IS NULL OR jsonb_typeof(p_players) <> 'array' THEN
    RAISE EXCEPTION 'p_players must be a JSON array';
  END IF;

  player_count := jsonb_array_length(p_players);
  IF player_count < 2 THEN
    RAISE EXCEPTION 'p_players must include at least 2 players';
  END IF;

  SELECT CASE
    WHEN COALESCE(p_ended_early, false) THEN NULL
    ELSE (
      SELECT (entry->>'user_id')::uuid
      FROM jsonb_array_elements(p_players) AS entry
      WHERE COALESCE((entry->>'placement')::integer, 0) = 1
        AND COALESCE((entry->>'left_early')::boolean, false) = false
      LIMIT 1
    )
  END
  INTO winner;

  INSERT INTO public.matches (
    id,
    room_id,
    mode,
    status,
    winner_user_id,
    player_count,
    rounds_played,
    started_at,
    ended_at,
    ended_early
  )
  VALUES (
    p_match_id,
    COALESCE(p_room_id, ''),
    'online',
    CASE WHEN COALESCE(p_ended_early, false) THEN 'abandoned' ELSE 'completed' END,
    winner,
    player_count,
    GREATEST(COALESCE(p_rounds_played, 0), 0),
    COALESCE(p_started_at, now()),
    COALESCE(p_ended_at, now()),
    COALESCE(p_ended_early, false)
  )
  ON CONFLICT (id) DO NOTHING
  RETURNING id INTO inserted_id;

  IF inserted_id IS NULL THEN
    RETURN;
  END IF;

  FOR player IN SELECT value FROM jsonb_array_elements(p_players)
  LOOP
    player_user_id := NULLIF(player->>'user_id', '')::uuid;
    IF player_user_id IS NULL THEN
      RAISE EXCEPTION 'each player requires user_id';
    END IF;

    player_placement := COALESCE((player->>'placement')::integer, 0);
    player_score := COALESCE((player->>'score')::integer, 0);
    player_rounds_won := GREATEST(COALESCE((player->>'rounds_won')::integer, 0), 0);
    player_left_early := COALESCE((player->>'left_early')::boolean, false);

    SELECT display_name INTO player_display_name
    FROM public.profiles
    WHERE user_id = player_user_id;

    INSERT INTO public.match_players (
      match_id,
      user_id,
      display_name,
      placement,
      score,
      rounds_won,
      left_early
    )
    VALUES (
      p_match_id,
      player_user_id,
      COALESCE(NULLIF(btrim(player_display_name), ''), 'Player'),
      CASE WHEN player_placement >= 1 THEN player_placement ELSE NULL END,
      player_score,
      player_rounds_won,
      player_left_early
    );

    win_increment := CASE
      WHEN NOT COALESCE(p_ended_early, false)
        AND player_placement = 1
        AND NOT player_left_early
      THEN 1
      ELSE 0
    END;

    INSERT INTO public.stats (
      user_id,
      games_played,
      wins,
      rounds_won
    )
    VALUES (
      player_user_id,
      1,
      win_increment,
      player_rounds_won
    )
    ON CONFLICT (user_id) DO UPDATE SET
      games_played = public.stats.games_played + 1,
      wins = public.stats.wins + EXCLUDED.wins,
      rounds_won = public.stats.rounds_won + EXCLUDED.rounds_won;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.record_online_match_result(uuid, text, timestamptz, timestamptz, int, boolean, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_online_match_result(uuid, text, timestamptz, timestamptz, int, boolean, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.record_online_match_result(uuid, text, timestamptz, timestamptz, int, boolean, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.record_online_match_result(uuid, text, timestamptz, timestamptz, int, boolean, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- Safety net: dashboard / cascade profile deletes still anonymize history
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.anonymize_match_history_before_profile_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.match_players
  SET user_id = NULL,
      display_name = 'Deleted player'
  WHERE user_id = OLD.user_id;

  UPDATE public.matches
  SET winner_user_id = NULL
  WHERE winner_user_id = OLD.user_id;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS profiles_anonymize_match_history ON public.profiles;
CREATE TRIGGER profiles_anonymize_match_history
  BEFORE DELETE ON public.profiles
  FOR EACH ROW
  EXECUTE PROCEDURE public.anonymize_match_history_before_profile_delete();

-- ---------------------------------------------------------------------------
-- Service-role helper used by DELETE /api/account
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.delete_account_owned_data(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  UPDATE public.match_players
  SET user_id = NULL,
      display_name = 'Deleted player'
  WHERE user_id = p_user_id;

  UPDATE public.matches
  SET winner_user_id = NULL
  WHERE winner_user_id = p_user_id;

  DELETE FROM public.reports
  WHERE reporter_id = p_user_id;

  DELETE FROM public.blocks
  WHERE blocker_id = p_user_id
     OR blocked_user_id = p_user_id;

  DELETE FROM public.friendships
  WHERE requester_id = p_user_id
     OR addressee_id = p_user_id;

  DELETE FROM public.stats
  WHERE user_id = p_user_id;

  DELETE FROM public.bans
  WHERE user_id = p_user_id;

  DELETE FROM public.profiles
  WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_account_owned_data(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_account_owned_data(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.delete_account_owned_data(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.delete_account_owned_data(uuid) TO service_role;
