-- The Live provider cannot forget an already-delivered prompt. A monotonic
-- counter lets a gateway detect even an off/on change between two polls.
-- Keep it separate from conversation history and the learning revision.
ALTER TABLE public.profiles ADD COLUMN device_context_revision integer NOT NULL DEFAULT 0;

CREATE FUNCTION public.sammy_change_device_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  NEW.device_context_revision := OLD.device_context_revision + 1;

  -- All device admissions lock the profile first. Retire old leases before
  -- another transcript, tool reservation or playback receipt can use them.
  -- A later moderation withdrawal may still hide a previously saved answer.
  UPDATE public.device_call_messages m
    SET state=CASE WHEN m.role='assistant' THEN 'withdrawn' ELSE 'interrupted' END,
        body=CASE WHEN m.role='assistant' THEN 'Response removed.' ELSE m.body END
    FROM public.device_calls c
    WHERE c.profile_id=OLD.id AND c.ended_at IS NULL AND m.call_id=c.id AND m.state='streaming';
  UPDATE public.voice_bindings b SET twenty_questions=NULL
    FROM public.device_calls c
    WHERE c.profile_id=OLD.id AND c.ended_at IS NULL AND b.id=c.binding_id
      AND b.twenty_questions->>'talk'=c.id::text;
  UPDATE public.device_calls SET ended_at=clock_timestamp(),end_reason='context_changed'
    WHERE profile_id=OLD.id AND ended_at IS NULL;

  -- A submitted note or delegated task can outlive its socket. Cancel only
  -- in-flight voice work. Preserve completed replies and independent projects.
  WITH stopped AS (
    UPDATE public.turns SET status='cancelled',reply_preview=NULL
      WHERE profile_id=OLD.id AND voice_attempt_id IS NOT NULL AND status IN ('pending','running')
      RETURNING voice_attempt_id
  )
  UPDATE public.voice_attempts a SET state='cancelled' FROM public.voice_bindings b
    WHERE b.profile_id=OLD.id AND a.binding_id=b.id AND
      (a.state='transcribing' OR (a.state='dispatched' AND a.id IN (SELECT voice_attempt_id FROM stopped)));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_change_device_context() FROM PUBLIC;

-- Alphabetical trigger order puts this after apply_profile_access, including
-- cascading household updates. Browser dictation and Google have no handheld
-- grants. Quiet hours use the normal drain path. Automatic learning and new
-- facts leave memory_edited_at unchanged.
CREATE TRIGGER change_device_context BEFORE UPDATE ON public.profiles
  FOR EACH ROW WHEN (
    (OLD.memory_enabled AND (NOT NEW.memory_enabled OR NEW.memory_edited_at IS DISTINCT FROM OLD.memory_edited_at))
    OR (OLD.allow_devices AND NOT NEW.allow_devices)
    OR (OLD.allow_workspace AND NOT NEW.allow_workspace)
    OR (OLD.allow_location AND NOT NEW.allow_location)
    OR (OLD.allow_weather AND NOT NEW.allow_weather)
    OR (OLD.allow_images AND NOT NEW.allow_images)
    OR (OLD.allow_web AND NOT NEW.allow_web)
  ) EXECUTE FUNCTION public.sammy_change_device_context();
