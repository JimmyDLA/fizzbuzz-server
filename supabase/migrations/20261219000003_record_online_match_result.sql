-- Persist finished online matches and increment per-player stats.
-- ON-3 created public.stats (games_played, wins, …), not player_stats.
-- match_players.left_early already exists; this migration adds the remaining
-- columns the recorder needs and a service-role-only RPC.

ALTER TABLE public.matches
  ADD COLUMN IF NOT EXISTS ended_early boolean NOT NULL DEFAULT false;

ALTER TABLE public.match_players
  ADD COLUMN IF NOT EXISTS rounds_won integer NOT NULL DEFAULT 0;

ALTER TABLE public.match_players
  DROP CONSTRAINT IF EXISTS match_players_rounds_won_nonnegative;

ALTER TABLE public.match_players
  ADD CONSTRAINT match_players_rounds_won_nonnegative CHECK (rounds_won >= 0);

ALTER TABLE public.stats
  ADD COLUMN IF NOT EXISTS rounds_won integer NOT NULL DEFAULT 0;

ALTER TABLE public.stats
  DROP CONSTRAINT IF EXISTS stats_rounds_won_nonnegative;

ALTER TABLE public.stats
  ADD CONSTRAINT stats_rounds_won_nonnegative CHECK (rounds_won >= 0);

COMMENT ON COLUMN public.matches.ended_early IS
  'True when an online match stopped because fewer than 3 connected players remained.';
COMMENT ON COLUMN public.match_players.rounds_won IS
  'Mini-game rounds this player won in the match.';
COMMENT ON COLUMN public.stats.rounds_won IS
  'Lifetime mini-game rounds won across recorded online matches.';

-- Record one online match. p_match_id is the idempotency key: a second call
-- with the same id returns without inserting rows or incrementing stats.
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

  -- Only the first writer of this match id continues. A retry or duplicate
  -- call hits the primary key and returns without touching player stats.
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

    INSERT INTO public.match_players (
      match_id,
      user_id,
      placement,
      score,
      rounds_won,
      left_early
    )
    VALUES (
      p_match_id,
      player_user_id,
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
