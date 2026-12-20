-- Display name onboarding: confirmation flag, 7-day rename cooldown, and
-- confirmed-name length of 3–16. Existing unconfirmed rows keep the original
-- 1–32 length so signup placeholders (email prefixes, "Player") still load.

ALTER TABLE public.profiles
  ADD COLUMN display_name_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN display_name_updated_at timestamptz;

COMMENT ON COLUMN public.profiles.display_name_confirmed IS
  'False until the player finishes display-name onboarding. First confirmation skips the rename cooldown.';
COMMENT ON COLUMN public.profiles.display_name_updated_at IS
  'When the confirmed display name was last set. Null until the first confirmation.';

ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_display_name_length;

-- Unconfirmed names keep the original 1–32 rule. Confirmed names must be 3–16.
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_display_name_length
  CHECK (
    (
      display_name_confirmed
      AND char_length(display_name) BETWEEN 3 AND 16
    )
    OR (
      NOT display_name_confirmed
      AND char_length(btrim(display_name)) BETWEEN 1 AND 32
    )
  );

-- Stamp confirmation time, block authenticated renames inside 7 days, and keep
-- clients from clearing confirmation or rewriting the cooldown timestamp.
CREATE OR REPLACE FUNCTION public.enforce_profile_display_name()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  actor uuid := (SELECT auth.uid());
  cooldown interval := interval '7 days';
  confirming boolean;
  renaming boolean;
BEGIN
  confirming := NEW.display_name_confirmed AND (TG_OP = 'INSERT' OR NOT OLD.display_name_confirmed);
  renaming := TG_OP = 'UPDATE' AND NEW.display_name IS DISTINCT FROM OLD.display_name;

  IF TG_OP = 'INSERT' THEN
    IF NEW.display_name_confirmed THEN
      NEW.display_name_updated_at := COALESCE(NEW.display_name_updated_at, now());
    END IF;
    RETURN NEW;
  END IF;

  IF actor IS NOT NULL THEN
    IF OLD.display_name_confirmed AND NOT NEW.display_name_confirmed THEN
      RAISE EXCEPTION 'display name confirmation cannot be cleared';
    END IF;
  END IF;

  IF OLD.display_name_confirmed
     AND OLD.display_name_updated_at IS NOT NULL
     AND renaming
     AND now() < OLD.display_name_updated_at + cooldown THEN
    IF actor IS NOT NULL THEN
      RAISE EXCEPTION 'display name can be changed again after %',
        (OLD.display_name_updated_at + cooldown);
    END IF;
  END IF;

  IF confirming OR (renaming AND (NEW.display_name_confirmed OR OLD.display_name_confirmed)) THEN
    NEW.display_name_confirmed := true;
    NEW.display_name_updated_at := now();
  ELSIF actor IS NOT NULL THEN
    -- Presence, avatar, and other non-rename updates must not reset the cooldown.
    NEW.display_name_updated_at := OLD.display_name_updated_at;
    NEW.display_name_confirmed := OLD.display_name_confirmed;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER profiles_enforce_display_name
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE PROCEDURE public.enforce_profile_display_name();

-- RLS is unchanged: profiles_update_own still lets a signed-in user update
-- their own row, including the new display-name columns.
