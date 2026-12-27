-- Allow a service-role moderator reset to restore an unconfirmed fallback
-- name and clear the 7-day rename cooldown. Authenticated clients still
-- cannot clear confirmation or skip the cooldown.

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

  -- Service-role moderator reset: keep the unconfirmed fallback and a null cooldown.
  IF actor IS NULL AND NEW.display_name_confirmed IS FALSE THEN
    NEW.display_name_confirmed := false;
    RETURN NEW;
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
