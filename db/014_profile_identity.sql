-- A profile edit is a boundary for learning and for prompts already in
-- flight. It does not erase history, projects or the member's saved facts.
ALTER TABLE public.profiles
  ADD COLUMN identity_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN identity_changed_at timestamptz NOT NULL DEFAULT '-infinity';

-- Revision zero keeps existing facts available after upgrading. Only a new
-- independent review can mark a claim as separate from the member's identity.
ALTER TABLE public.family_memories
  ADD COLUMN identity_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN profile_independent boolean NOT NULL DEFAULT false
    CHECK (NOT profile_independent OR source<>'edited');

CREATE FUNCTION public.sammy_stamp_memory_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  -- Leave missing or inaccessible profiles to the row policy and foreign key.
  NEW.identity_revision := coalesce(
    (SELECT p.identity_revision FROM public.profiles p WHERE p.id=NEW.profile_id),0);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_stamp_memory_identity() FROM PUBLIC;
CREATE TRIGGER stamp_memory_identity BEFORE INSERT ON public.family_memories
  FOR EACH ROW EXECUTE FUNCTION public.sammy_stamp_memory_identity();

-- The Settings browser reads the underlying rows, including paused records.
-- Restrict model and learning paths before ranking, counting or lookup by ID.
CREATE VIEW public.sammy_recall_memories WITH (security_invoker=true) AS
  SELECT m.id,m.profile_id,m.text,m.topic,m.source,m.version,m.search_document,m.updated_at,m.confirmed_at
    FROM public.family_memories m JOIN public.profiles p ON p.id=m.profile_id
    WHERE p.memory_enabled AND NOT m.private_google
      AND (m.profile_independent OR m.identity_revision=p.identity_revision);

CREATE FUNCTION public.sammy_change_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  NEW.identity_revision := OLD.identity_revision+1;
  NEW.identity_changed_at := clock_timestamp();
  NEW.memory_revision := OLD.memory_revision+1;
  NEW.memory_edited_at := NEW.identity_changed_at;
  -- Initial prompts, completed lookups, drafts and reviews may all contain
  -- the old details. Unclaimed jobs have no snapshot and can start normally.
  UPDATE public.turns t SET status='cancelled',reply_preview=NULL
    FROM public.browser_turn_jobs j WHERE j.profile_id=OLD.id AND t.profile_id=j.profile_id
      AND t.id=j.turn_id AND t.status IN ('pending','running') AND j.context IS NOT NULL;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_change_identity() FROM PUBLIC;

-- Run before change_device_context. Saving a picture, colour, or unchanged
-- profile must not end a call or suspend any facts.
CREATE TRIGGER bump_profile_identity BEFORE UPDATE OF name,preferred_name,gender_or_pronouns,birthday,age_band
  ON public.profiles FOR EACH ROW WHEN (
    (OLD.name,OLD.preferred_name,OLD.gender_or_pronouns,OLD.birthday,OLD.age_band)
    IS DISTINCT FROM (NEW.name,NEW.preferred_name,NEW.gender_or_pronouns,NEW.birthday,NEW.age_band)
  ) EXECUTE FUNCTION public.sammy_change_identity();

-- Live keeps earlier prompts. Retire the call and outstanding voice work
-- even when this member has never enabled memory.
CREATE OR REPLACE TRIGGER change_device_context BEFORE UPDATE ON public.profiles
  FOR EACH ROW WHEN (
    OLD.identity_revision IS DISTINCT FROM NEW.identity_revision
    OR (OLD.memory_enabled AND (NOT NEW.memory_enabled OR NEW.memory_edited_at IS DISTINCT FROM OLD.memory_edited_at))
    OR (OLD.allow_devices AND NOT NEW.allow_devices)
    OR (OLD.allow_workspace AND NOT NEW.allow_workspace)
    OR (OLD.allow_location AND NOT NEW.allow_location)
    OR (OLD.allow_weather AND NOT NEW.allow_weather)
    OR (OLD.allow_images AND NOT NEW.allow_images)
    OR (OLD.allow_web AND NOT NEW.allow_web)
  ) EXECUTE FUNCTION public.sammy_change_device_context();

-- Re-enabling a single record is also a versioned change to the set of
-- facts visible to a replacement worker.
CREATE OR REPLACE TRIGGER memory_changed AFTER INSERT OR DELETE
  OR UPDATE OF text,topic,terms,source,private_google,identity_revision,profile_independent
  ON public.family_memories FOR EACH ROW EXECUTE FUNCTION public.sammy_memory_changed();
