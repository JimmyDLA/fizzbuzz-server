-- ON-16: align reports with the moderation API, add blocks, and keep bans
-- consistent with ON-8 join enforcement. Safe to re-run.

-- ---------------------------------------------------------------------------
-- reports: note, ON-16 reasons, 24h distinct-reporter lookup index
-- ---------------------------------------------------------------------------

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS note text;

-- Preserve any earlier free-text details under the new note column.
UPDATE public.reports
SET note = left(btrim(details), 500)
WHERE note IS NULL
  AND details IS NOT NULL
  AND btrim(details) <> '';

UPDATE public.reports
SET reason = 'offensive_name'
WHERE reason = 'inappropriate_name';

UPDATE public.reports
SET reason = 'other'
WHERE reason = 'griefing';

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'reports'
      AND c.contype = 'c'
      AND (
        pg_get_constraintdef(c.oid) ILIKE '%reason%'
        OR pg_get_constraintdef(c.oid) ILIKE '%details%'
        OR pg_get_constraintdef(c.oid) ILIKE '%note%'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.reports DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_reason_check;
ALTER TABLE public.reports
  ADD CONSTRAINT reports_reason_check
  CHECK (reason IN ('offensive_name', 'cheating', 'harassment', 'other'));

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_note_length;
ALTER TABLE public.reports
  ADD CONSTRAINT reports_note_length
  CHECK (note IS NULL OR char_length(note) <= 500);

CREATE INDEX IF NOT EXISTS reports_reported_user_created_idx
  ON public.reports (reported_user_id, created_at DESC);

-- reporter_id already cascades on profile delete (ON-17). Keep reported_user_id
-- cascading as well so leftover rows cannot linger after an account wipe.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'reports'
      AND c.contype = 'f'
      AND pg_get_constraintdef(c.oid) ILIKE '%reporter_id%ON DELETE CASCADE%'
  ) THEN
    ALTER TABLE public.reports
      DROP CONSTRAINT IF EXISTS reports_reporter_id_fkey;
    ALTER TABLE public.reports
      ADD CONSTRAINT reports_reporter_id_fkey
      FOREIGN KEY (reporter_id) REFERENCES public.profiles (user_id) ON DELETE CASCADE;
  END IF;
END $$;

-- Reports are filed through the game server (service role) so rate limits and
-- the 3-reporter cooldown cannot be bypassed with the anon/authenticated key.
DROP POLICY IF EXISTS reports_insert_reporter ON public.reports;
REVOKE INSERT ON TABLE public.reports FROM authenticated;
GRANT SELECT ON TABLE public.reports TO authenticated;

-- ---------------------------------------------------------------------------
-- blocks
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.blocks (
  blocker_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  blocked_user_id uuid NOT NULL REFERENCES public.profiles (user_id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_user_id),
  CONSTRAINT blocks_no_self CHECK (blocker_id <> blocked_user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS blocks_blocker_blocked_uidx
  ON public.blocks (blocker_id, blocked_user_id);

CREATE INDEX IF NOT EXISTS blocks_blocked_user_id_idx
  ON public.blocks (blocked_user_id);

REVOKE ALL ON TABLE public.blocks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.blocks TO authenticated;

ALTER TABLE public.blocks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS blocks_select_own ON public.blocks;
CREATE POLICY blocks_select_own
  ON public.blocks
  FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.uid()) = blocker_id
    OR (SELECT auth.uid()) = blocked_user_id
  );

-- ---------------------------------------------------------------------------
-- bans (ON-8): user_id, reason, optional expires_at. Recreate the active-ban
-- lookup index if a previous environment is missing it.
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS bans_active_user_expires_idx
  ON public.bans (user_id, expires_at)
  WHERE revoked_at IS NULL;
