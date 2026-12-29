-- Independent household settings. Keep the existing household choices on
-- upgrade. Only new installations get the opt-in defaults.
ALTER TABLE public.profiles DROP CONSTRAINT profile_household_tools;
ALTER TABLE public.households
  DROP CONSTRAINT households_id_allow_web_allow_images_allow_workspace_key,
  ALTER COLUMN time_zone SET DEFAULT 'UTC',
  ALTER COLUMN allow_web SET DEFAULT false,
  ALTER COLUMN allow_images SET DEFAULT false,
  ALTER COLUMN allow_workspace SET DEFAULT false,
  ADD COLUMN allow_weather boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_location boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_google boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_dictation boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_devices boolean NOT NULL DEFAULT false,
  ADD COLUMN display_name text CHECK (length(display_name) BETWEEN 1 AND 64 AND display_name !~ '[[:cntrl:]]'),
  ADD COLUMN support_contact text CHECK (length(support_contact) BETWEEN 1 AND 160 AND support_contact !~ '[[:cntrl:]]'),
  ADD COLUMN privacy_url text CHECK (length(privacy_url) <= 512 AND privacy_url LIKE 'https://%'),
  ADD COLUMN confirmed_at timestamptz,
  ADD COLUMN settings_revision integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT household_access UNIQUE (id, allow_web, allow_images, allow_workspace,
    allow_weather, allow_location, allow_google, allow_dictation, allow_devices);

ALTER TABLE public.profiles
  ALTER COLUMN time_zone SET DEFAULT 'UTC',
  ALTER COLUMN memory_enabled SET DEFAULT false,
  ALTER COLUMN allow_auto_memory SET DEFAULT false,
  ADD COLUMN age_band text CHECK (age_band IS NULL OR (birthday IS NULL AND age_band IN ('under 8','8–12','13+'))),
  ADD COLUMN rules_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN access_epoch integer NOT NULL DEFAULT 0,
  ADD COLUMN permit_web boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_images boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_workspace boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_weather boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_location boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_google boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_dictation boolean NOT NULL DEFAULT true,
  ADD COLUMN permit_devices boolean NOT NULL DEFAULT true,
  ADD COLUMN allow_weather boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_location boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_google boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_dictation boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_devices boolean NOT NULL DEFAULT false,
  ADD COLUMN household_web boolean NOT NULL DEFAULT false,
  ADD COLUMN household_images boolean NOT NULL DEFAULT false,
  ADD COLUMN household_workspace boolean NOT NULL DEFAULT false,
  ADD COLUMN household_weather boolean NOT NULL DEFAULT false,
  ADD COLUMN household_location boolean NOT NULL DEFAULT false,
  ADD COLUMN household_google boolean NOT NULL DEFAULT false,
  ADD COLUMN household_dictation boolean NOT NULL DEFAULT false,
  ADD COLUMN household_devices boolean NOT NULL DEFAULT false;

UPDATE public.profiles SET household_web=allow_web, household_images=allow_images,
  household_workspace=allow_workspace;

-- The FK serializes concurrent inserts and household changes. Its cascade
-- never overwrites the profile's own choices. The service has no UPDATE
-- grant on either the mirrors (household_*) or the effective flags (allow_*).
ALTER TABLE public.profiles ADD CONSTRAINT profile_household_access
  FOREIGN KEY (household_id, household_web, household_images, household_workspace,
    household_weather, household_location, household_google, household_dictation, household_devices)
  REFERENCES public.households(id, allow_web, allow_images, allow_workspace,
    allow_weather, allow_location, allow_google, allow_dictation, allow_devices)
  ON UPDATE CASCADE ON DELETE CASCADE;

DROP TRIGGER inherit_household_tools ON public.profiles;
DROP FUNCTION public.sammy_inherit_household_tools();

CREATE FUNCTION public.sammy_apply_profile_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT allow_web, allow_images, allow_workspace, allow_weather, allow_location,
      allow_google, allow_dictation, allow_devices
    INTO STRICT NEW.household_web, NEW.household_images, NEW.household_workspace,
      NEW.household_weather, NEW.household_location, NEW.household_google,
      NEW.household_dictation, NEW.household_devices
    FROM public.households WHERE id=NEW.household_id FOR SHARE;
  END IF;
  NEW.allow_web := NEW.household_web AND NEW.permit_web;
  NEW.allow_images := NEW.household_images AND NEW.permit_images;
  NEW.allow_workspace := NEW.household_workspace AND NEW.permit_workspace;
  NEW.allow_weather := NEW.household_weather AND NEW.permit_weather;
  NEW.allow_location := NEW.household_location AND NEW.permit_location;
  NEW.allow_google := NEW.household_google AND NEW.permit_google;
  NEW.allow_dictation := NEW.household_dictation AND NEW.permit_dictation;
  NEW.allow_devices := NEW.household_devices AND NEW.permit_devices;
  IF NOT NEW.allow_location THEN NEW.use_current_location := false; END IF;
  IF TG_OP='UPDATE' AND
    (OLD.allow_devices,OLD.allow_google,OLD.allow_location,OLD.allow_weather,OLD.allow_web,OLD.allow_images,
      OLD.allow_workspace,OLD.allow_dictation)
    IS DISTINCT FROM
    (NEW.allow_devices,NEW.allow_google,NEW.allow_location,NEW.allow_weather,NEW.allow_web,NEW.allow_images,
      NEW.allow_workspace,NEW.allow_dictation) THEN
    NEW.access_epoch := OLD.access_epoch+1;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_apply_profile_access() FROM PUBLIC;

-- PostgreSQL runs triggers of the same kind alphabetically. Apply access
-- before change_profile_tools decides which accepted jobs have lost a grant.
CREATE TRIGGER apply_profile_access BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.sammy_apply_profile_access();
DROP TRIGGER revoke_pending_pdfs ON public.profiles;
CREATE TRIGGER revoke_pending_pdfs AFTER UPDATE ON public.profiles
  FOR EACH ROW WHEN (OLD.allow_workspace AND NOT NEW.allow_workspace)
  EXECUTE FUNCTION public.sammy_revoke_pending_pdfs();

DROP TRIGGER admin_profile_rules ON public.profiles;
CREATE TRIGGER admin_profile_rules BEFORE UPDATE ON public.profiles FOR EACH ROW
  WHEN ((NEW.quiet_start,NEW.quiet_end,NEW.allow_auto_memory,NEW.memory_enabled,NEW.age_band,
    NEW.permit_web,NEW.permit_images,NEW.permit_workspace,NEW.permit_weather,NEW.permit_location,
    NEW.permit_google,NEW.permit_dictation,NEW.permit_devices)
    IS DISTINCT FROM
    (OLD.quiet_start,OLD.quiet_end,OLD.allow_auto_memory,OLD.memory_enabled,OLD.age_band,
    OLD.permit_web,OLD.permit_images,OLD.permit_workspace,OLD.permit_weather,OLD.permit_location,
    OLD.permit_google,OLD.permit_dictation,OLD.permit_devices))
  EXECUTE FUNCTION public.sammy_guard_profile_rules();

-- An owner editing quiet hours should see a conflict if the household clock
-- or permissions changed in another tab. The form compares both revision IDs.
CREATE FUNCTION public.sammy_bump_settings() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='profiles' THEN NEW.rules_revision := OLD.rules_revision+1;
  ELSE NEW.settings_revision := OLD.settings_revision+1;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_bump_settings() FROM PUBLIC;
CREATE TRIGGER changed_rules BEFORE UPDATE OF quiet_start, quiet_end, memory_enabled,
  allow_auto_memory, permit_web, permit_images, permit_workspace, permit_weather, permit_location,
  permit_google, permit_dictation, permit_devices ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.sammy_bump_settings();
CREATE TRIGGER changed_settings BEFORE UPDATE ON public.households
  FOR EACH ROW EXECUTE FUNCTION public.sammy_bump_settings();

ALTER TABLE public.voice_bindings
  ADD COLUMN label text CHECK (length(label) BETWEEN 1 AND 48 AND label !~ '[[:cntrl:]]'),
  ADD COLUMN last_used_at timestamptz;

-- Only new grants enable third-party services. Invalidate old credentials on
-- removal so they cannot spring back to life on a later permission change.
CREATE OR REPLACE FUNCTION public.sammy_device_profile(token_digest bytea) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT b.profile_id FROM public.voice_bindings b JOIN public.profiles p ON p.id=b.profile_id
  WHERE b.token_hash=token_digest AND b.revoked_at IS NULL AND b.expires_at>now() AND p.allow_devices
$$;

CREATE FUNCTION public.sammy_revoke_profile_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.allow_devices AND NOT NEW.allow_devices THEN
    UPDATE public.voice_bindings SET revoked_at=clock_timestamp()
      WHERE profile_id=OLD.id AND revoked_at IS NULL;
    DELETE FROM public.device_pairings WHERE profile_id=OLD.id AND claimed_at IS NULL;
    UPDATE public.voice_attempts SET state='cancelled'
      WHERE binding_id IN (SELECT id FROM public.voice_bindings WHERE profile_id=OLD.id)
        AND state IN ('transcribing','dispatched');
    UPDATE public.turns SET status='cancelled' WHERE profile_id=OLD.id
      AND voice_attempt_id IS NOT NULL AND status IN ('pending','running');
  END IF;
  IF OLD.allow_google AND NOT NEW.allow_google THEN
    UPDATE public.google_workspace_actions
      SET status=CASE WHEN dispatched_at IS NULL THEN 'declined' ELSE 'unknown' END, arguments=NULL
      WHERE profile_id=OLD.id AND status IN ('pending','running');
    UPDATE public.google_workspace_accounts SET needs_reauth=true, refresh_credential=''
      WHERE profile_id=OLD.id;
    UPDATE public.turns SET status='cancelled' WHERE profile_id=OLD.id
      AND private_google AND status IN ('pending','running');
  END IF;
  IF (OLD.allow_location AND NOT NEW.allow_location) OR (OLD.allow_weather AND NOT NEW.allow_weather) THEN
    UPDATE public.turns SET location_state=NULL, location_ticket=NULL, location_until=NULL,
      weather_lat=NULL, weather_lon=NULL, weather_place=NULL
      WHERE profile_id=OLD.id AND status IN ('pending','running');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_revoke_profile_access() FROM PUBLIC;
CREATE TRIGGER revoke_profile_access AFTER UPDATE ON public.profiles FOR EACH ROW
  WHEN ((OLD.allow_devices,OLD.allow_google,OLD.allow_location,OLD.allow_weather)
    IS DISTINCT FROM (NEW.allow_devices,NEW.allow_google,NEW.allow_location,NEW.allow_weather))
  EXECUTE FUNCTION public.sammy_revoke_profile_access();

-- Existing synthetic 001 rows have no grant for the new opt-in services.
-- Any later opt-in requires fresh device proof or Google consent.
UPDATE public.voice_bindings SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
DELETE FROM public.device_pairings WHERE claimed_at IS NULL;
UPDATE public.google_workspace_accounts SET needs_reauth=true, refresh_credential='';
UPDATE public.google_workspace_actions
  SET status=CASE WHEN dispatched_at IS NULL THEN 'declined' ELSE 'unknown' END, arguments=NULL
  WHERE status IN ('pending','running');

-- Append-only owner history. Version zero is the packaged character with
-- no owner text. Restoring any version appends a new row.
CREATE TABLE public.instruction_revisions (
  household_id uuid NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
  profile_id uuid,
  revision integer NOT NULL CHECK (revision > 0),
  previous integer GENERATED ALWAYS AS (revision - 1) STORED,
  restored_from integer CHECK (restored_from >= 0 AND restored_from < revision),
  guidance text NOT NULL CHECK (length(guidance) <= CASE WHEN profile_id IS NULL THEN 1600 ELSE 600 END),
  explanation text NOT NULL DEFAULT '' CHECK (length(explanation) <= 140),
  author text NOT NULL DEFAULT public.sammy_owner(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (household_id,profile_id) REFERENCES public.profiles(household_id,id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (household_id,profile_id,revision)
);
ALTER TABLE public.instruction_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_instruction_history ON public.instruction_revisions FOR SELECT
  USING (public.sammy_admin_of(household_id));
CREATE POLICY owner_instruction_append ON public.instruction_revisions FOR INSERT
  WITH CHECK (public.sammy_admin_of(household_id) AND author=public.sammy_owner());

-- Device and worker transactions have profile scope only. Web requests
-- additionally carry a verified actor. Never expose history or other profiles.
CREATE FUNCTION public.sammy_active_instructions()
RETURNS TABLE (shared text, personal text, shared_version integer, personal_version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce(h.guidance,''), coalesce(m.guidance,''), coalesce(h.revision,0), coalesce(m.revision,0)
  FROM public.profiles p
  LEFT JOIN LATERAL (SELECT guidance,revision FROM public.instruction_revisions
    WHERE household_id=p.household_id AND profile_id IS NULL ORDER BY revision DESC LIMIT 1) h ON true
  LEFT JOIN LATERAL (SELECT guidance,revision FROM public.instruction_revisions
    WHERE household_id=p.household_id AND profile_id=p.id ORDER BY revision DESC LIMIT 1) m ON true
  WHERE p.id=public.sammy_profile() AND (public.sammy_owner() IS NULL OR EXISTS (
    SELECT FROM public.memberships a WHERE a.user_id=public.sammy_owner()
      AND a.household_id=p.household_id AND (a.role='owner' OR a.profile_id=p.id)
  ))
$$;
REVOKE ALL ON FUNCTION public.sammy_active_instructions() FROM PUBLIC;

-- Invalidate stale model editors and snapshots of service prerequisites.
CREATE FUNCTION public.sammy_model_settings_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.households SET settings_revision=settings_revision+1 WHERE id=NEW.household_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_model_settings_changed() FROM PUBLIC;
CREATE TRIGGER model_settings_changed AFTER INSERT OR UPDATE OF models ON public.household_model_settings
  FOR EACH ROW EXECUTE FUNCTION public.sammy_model_settings_changed();

-- Keep existing memories inspectable and deletable when memory is off.
-- Only approved writes to an enabled profile may change the projection.
CREATE POLICY memory_insert_enabled ON public.family_memories AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT FROM public.profiles p WHERE p.id=profile_id AND p.memory_enabled));
CREATE POLICY memory_update_enabled ON public.family_memories AS RESTRICTIVE FOR UPDATE
  USING (EXISTS (SELECT FROM public.profiles p WHERE p.id=profile_id AND p.memory_enabled))
  WITH CHECK (EXISTS (SELECT FROM public.profiles p WHERE p.id=profile_id AND p.memory_enabled));
