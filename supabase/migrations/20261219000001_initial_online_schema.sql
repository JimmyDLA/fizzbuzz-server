-- Initial online schema: profiles, friendships, stats, matches, match_players, reports, bans.
-- Display names are searchable case-insensitively and are not unique, so two players may share a name.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Shared updated_at trigger
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------

CREATE TABLE public.profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  display_name text NOT NULL,
  avatar_color text NOT NULL DEFAULT '#FACC15',
  status text NOT NULL DEFAULT 'offline',
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT profiles_display_name_length
    CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 32),
  CONSTRAINT profiles_display_name_trimmed
    CHECK (display_name = btrim(display_name)),
  CONSTRAINT profiles_avatar_color_hex
    CHECK (avatar_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT profiles_status_check
    CHECK (status IN ('online', 'in_game', 'away', 'offline'))
);

-- Friend search uses lower(display_name). Duplicates are allowed.
CREATE INDEX profiles_display_name_lower_idx
  ON public.profiles (lower(display_name));

CREATE TRIGGER profiles_set_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE PROCEDURE public.set_updated_at();

-- ---------------------------------------------------------------------------
-- friendships
-- ---------------------------------------------------------------------------

CREATE TABLE public.friendships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  addressee_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT friendships_no_self CHECK (requester_id <> addressee_id),
  CONSTRAINT friendships_status_check CHECK (status IN ('pending', 'accepted', 'blocked'))
);

-- Canonical pair uniqueness: A->B and B->A cannot both exist.
CREATE UNIQUE INDEX friendships_canonical_pair_uidx
  ON public.friendships (
    LEAST(requester_id, addressee_id),
    GREATEST(requester_id, addressee_id)
  );

CREATE INDEX friendships_requester_id_idx ON public.friendships (requester_id);
CREATE INDEX friendships_addressee_id_idx ON public.friendships (addressee_id);
CREATE INDEX friendships_addressee_status_idx ON public.friendships (addressee_id, status);

CREATE TRIGGER friendships_set_updated_at
  BEFORE UPDATE ON public.friendships
  FOR EACH ROW
  EXECUTE PROCEDURE public.set_updated_at();

-- Clients may only accept a pending request (addressee) or block (either party).
-- Service-role writes skip this check because the caller uid is null.
CREATE OR REPLACE FUNCTION public.enforce_friendship_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  actor uuid := (SELECT auth.uid());
BEGIN
  IF NEW.requester_id IS DISTINCT FROM OLD.requester_id
     OR NEW.addressee_id IS DISTINCT FROM OLD.addressee_id THEN
    RAISE EXCEPTION 'friendship participants cannot be changed';
  END IF;

  IF actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF actor <> OLD.requester_id AND actor <> OLD.addressee_id THEN
    RAISE EXCEPTION 'only friendship participants can update this row';
  END IF;

  IF NEW.status = 'accepted' THEN
    IF OLD.status <> 'pending' OR actor <> OLD.addressee_id THEN
      RAISE EXCEPTION 'only the addressee can accept a pending friend request';
    END IF;
  ELSIF NEW.status = 'blocked' THEN
    NULL;
  ELSIF NEW.status = OLD.status THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'unsupported friendship status transition';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER friendships_enforce_update
  BEFORE UPDATE ON public.friendships
  FOR EACH ROW
  EXECUTE PROCEDURE public.enforce_friendship_update();

-- ---------------------------------------------------------------------------
-- stats
-- ---------------------------------------------------------------------------

CREATE TABLE public.stats (
  user_id uuid PRIMARY KEY REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  games_played integer NOT NULL DEFAULT 0 CHECK (games_played >= 0),
  wins integer NOT NULL DEFAULT 0 CHECK (wins >= 0),
  losses integer NOT NULL DEFAULT 0 CHECK (losses >= 0),
  drinks_taken integer NOT NULL DEFAULT 0 CHECK (drinks_taken >= 0),
  drinks_dealt integer NOT NULL DEFAULT 0 CHECK (drinks_dealt >= 0),
  current_win_streak integer NOT NULL DEFAULT 0 CHECK (current_win_streak >= 0),
  best_win_streak integer NOT NULL DEFAULT 0 CHECK (best_win_streak >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER stats_set_updated_at
  BEFORE UPDATE ON public.stats
  FOR EACH ROW
  EXECUTE PROCEDURE public.set_updated_at();

-- ---------------------------------------------------------------------------
-- matches
-- ---------------------------------------------------------------------------

CREATE TABLE public.matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id text NOT NULL,
  mode text NOT NULL DEFAULT 'online' CHECK (mode IN ('online', 'private')),
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  winner_user_id uuid REFERENCES public.profiles (user_id) ON DELETE SET NULL,
  player_count integer NOT NULL CHECK (player_count >= 2),
  rounds_played integer NOT NULL DEFAULT 0 CHECK (rounds_played >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- match_players
-- ---------------------------------------------------------------------------

CREATE TABLE public.match_players (
  match_id uuid NOT NULL REFERENCES public.matches (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  placement integer CHECK (placement >= 1),
  score integer NOT NULL DEFAULT 0,
  drinks_taken integer NOT NULL DEFAULT 0 CHECK (drinks_taken >= 0),
  drinks_dealt integer NOT NULL DEFAULT 0 CHECK (drinks_dealt >= 0),
  left_early boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, user_id)
);

CREATE INDEX match_players_user_joined_idx
  ON public.match_players (user_id, joined_at DESC);

-- Bypass RLS so match policies can ask "is the caller in this match?"
-- without recursing through match_players policies.
CREATE OR REPLACE FUNCTION public.is_match_participant(p_match_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.match_players
    WHERE match_id = p_match_id
      AND user_id = (SELECT auth.uid())
  );
$$;

REVOKE ALL ON FUNCTION public.is_match_participant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_match_participant(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- reports
-- ---------------------------------------------------------------------------

CREATE TABLE public.reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  reported_user_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  match_id uuid REFERENCES public.matches (id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (reason IN ('harassment', 'cheating', 'inappropriate_name', 'griefing', 'other')),
  details text CHECK (details IS NULL OR char_length(details) <= 1000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'actioned', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reports_no_self CHECK (reporter_id <> reported_user_id)
);

CREATE INDEX reports_reported_user_id_idx ON public.reports (reported_user_id);
CREATE INDEX reports_status_created_idx ON public.reports (status, created_at DESC);

-- ---------------------------------------------------------------------------
-- bans
-- ---------------------------------------------------------------------------

CREATE TABLE public.bans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  reason text NOT NULL,
  banned_by text,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX bans_active_user_expires_idx
  ON public.bans (user_id, expires_at)
  WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Grants: authenticated clients get the minimum table privileges; writes that
-- must stay server-side are omitted so RLS is not the only line of defense.
-- ---------------------------------------------------------------------------

REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.friendships FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.stats FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.matches FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.match_players FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.reports FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.bans FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE ON TABLE public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.friendships TO authenticated;
GRANT SELECT ON TABLE public.stats TO authenticated;
GRANT SELECT ON TABLE public.matches TO authenticated;
GRANT SELECT ON TABLE public.match_players TO authenticated;
GRANT SELECT, INSERT ON TABLE public.reports TO authenticated;
GRANT SELECT ON TABLE public.bans TO authenticated;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.match_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bans ENABLE ROW LEVEL SECURITY;

-- profiles: any signed-in user can read names/status; only the owner writes.
CREATE POLICY profiles_select_authenticated
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY profiles_insert_own
  ON public.profiles
  FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY profiles_update_own
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- friendships: participants can read; requester creates pending; participants update/delete.
CREATE POLICY friendships_select_participants
  ON public.friendships
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) IN (requester_id, addressee_id));

CREATE POLICY friendships_insert_requester
  ON public.friendships
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = requester_id
    AND status = 'pending'
  );

CREATE POLICY friendships_update_participants
  ON public.friendships
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) IN (requester_id, addressee_id))
  WITH CHECK ((SELECT auth.uid()) IN (requester_id, addressee_id));

CREATE POLICY friendships_delete_participants
  ON public.friendships
  FOR DELETE
  TO authenticated
  USING ((SELECT auth.uid()) IN (requester_id, addressee_id));

-- stats: readable by signed-in users; client writes are denied (no INSERT/UPDATE/DELETE policies).
CREATE POLICY stats_select_authenticated
  ON public.stats
  FOR SELECT
  TO authenticated
  USING (true);

-- matches / match_players: participants (and co-players) can read; writes are service-role only.
CREATE POLICY matches_select_participants
  ON public.matches
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.match_players mp
      WHERE mp.match_id = matches.id
        AND mp.user_id = (SELECT auth.uid())
    )
  );

CREATE POLICY match_players_select_participants
  ON public.match_players
  FOR SELECT
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR public.is_match_participant(match_id)
  );

-- reports: reporter can file and later read their own reports.
CREATE POLICY reports_insert_reporter
  ON public.reports
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = reporter_id
    AND reporter_id <> reported_user_id
    AND status = 'open'
  );

CREATE POLICY reports_select_reporter
  ON public.reports
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = reporter_id);

-- bans: a player can see their own bans; writes are service-role only.
CREATE POLICY bans_select_own
  ON public.bans
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);
