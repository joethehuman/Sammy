-- Handheld audio always goes to this server. Streaming to a transcription
-- provider during capture also requires a separate operator opt-in.
ALTER TABLE public.profiles
  ADD COLUMN stream_notes boolean NOT NULL DEFAULT false,
  ADD COLUMN note_stream_revision integer NOT NULL DEFAULT 0;

CREATE FUNCTION public.sammy_change_note_stream() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.sammy_admin_of(OLD.household_id) THEN
    RAISE EXCEPTION 'Household admin required' USING ERRCODE='42501';
  END IF;
  IF NEW.stream_notes AND NOT NEW.allow_devices THEN
    RAISE EXCEPTION 'Enable handheld voice for this profile first' USING ERRCODE='23514';
  END IF;
  IF OLD.stream_notes AND NOT NEW.stream_notes THEN
    NEW.note_stream_revision := OLD.note_stream_revision+1;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_change_note_stream() FROM PUBLIC;

-- apply_profile_access runs first and computes effective device access.
CREATE TRIGGER change_note_stream BEFORE UPDATE OF stream_notes ON public.profiles
  FOR EACH ROW WHEN (NEW.stream_notes IS DISTINCT FROM OLD.stream_notes)
  EXECUTE FUNCTION public.sammy_change_note_stream();

DROP TRIGGER changed_rules ON public.profiles;
CREATE TRIGGER changed_rules BEFORE UPDATE OF quiet_start, quiet_end, memory_enabled,
  allow_auto_memory, permit_web, permit_images, permit_workspace, permit_weather, permit_location,
  permit_google, permit_dictation, permit_devices, stream_notes ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.sammy_bump_settings();
