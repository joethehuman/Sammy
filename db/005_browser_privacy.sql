-- A reply may resume with the exact context, decisions and tool results from
-- its previous worker. Keep the permissions actually used by those snapshots.
-- Reading historical messages is separate from reading saved facts.
ALTER TABLE public.browser_turn_jobs ADD COLUMN cached_access text[] NOT NULL DEFAULT '{}'
  CHECK (cached_access <@ ARRAY['memory','project','image_read','weather','location','google']);

-- Only needed by an upgrade that already contains a partially executed turn.
-- Pending turns without snapshots use the latest settings when they start.
WITH inputs AS (
  SELECT j.turn_id, j.context::jsonb -> 'context' AS c, j.reads, t.tool_outcomes, t.private_google
  FROM public.browser_turn_jobs j JOIN public.turns t ON j.turn_id=t.id
  WHERE j.context IS NOT NULL OR j.reads <> '{}'::jsonb
)
UPDATE public.browser_turn_jobs j SET cached_access = array_remove(ARRAY[
    CASE WHEN i.c @? '$.facts[0]' OR i.reads @? '$.*.recall[*] ? (@.kind == "memory")' THEN 'memory' END,
    CASE WHEN i.c @? '$.projectRequest' OR i.c @? '$.projectContext' OR i.c @? '$.recentProjectFiles[0]'
      OR i.c @? '$.projects[0]' OR i.c @? '$.recentAssets[*] ? (@.kind != "image" && @.kind != "note" && @.kind != "link")'
      OR i.c @? '$.selectedAsset.kind ? (@ != "image" && @ != "link" && @ != "note")'
      OR i.reads @? '$.*.assets[*] ? (@.kind != "image" && @.kind != "note" && @.kind != "link")'
      OR i.reads @? '$.*.asset.kind ? (@ != "image" && @ != "note" && @ != "link")'
      OR i.reads @? '$.*.versions[*] ? (@.kind != "image" && @.kind != "note" && @.kind != "link")'
      OR i.reads @? '$.*.recall[*] ? (@.kind == "game")'
      THEN 'project' END,
    CASE WHEN i.c @? '$.selectedAsset.kind ? (@ == "image")' OR i.c @? '$.recentAssets[*] ? (@.kind == "image")'
      OR i.c @? '$.savedArtwork[0]' OR i.reads @? '$.*.asset.kind ? (@ == "image")'
      OR i.reads @? '$.*.versions[*] ? (@.kind == "image")' OR i.reads @? '$.*.assets[*] ? (@.kind == "image")' THEN 'image_read' END,
    CASE WHEN i.tool_outcomes @> '[{"tool":"weather"}]' THEN 'weather' END,
    CASE WHEN i.tool_outcomes @> '[{"tool":"location"}]' THEN 'location' END,
    CASE WHEN i.private_google THEN 'google' END
  ],NULL)
  FROM inputs i WHERE j.turn_id=i.turn_id;

-- liveTurn locks the profile before reading or recording a snapshot. The
-- same lock serializes revocation with later decisions, browser replays and
-- publication. Settling a turn also removes its short-lived browser job.
CREATE FUNCTION public.sammy_revoke_browser_cache() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  withdrawn text[] := array_remove(ARRAY[
    CASE WHEN (OLD.memory_enabled AND NOT NEW.memory_enabled)
      OR NEW.memory_edited_at IS DISTINCT FROM OLD.memory_edited_at THEN 'memory' END,
    CASE WHEN OLD.allow_workspace AND NOT NEW.allow_workspace THEN 'project' END,
    CASE WHEN (OLD.allow_workspace OR OLD.allow_images) AND NOT (NEW.allow_workspace OR NEW.allow_images)
      THEN 'image_read' END,
    CASE WHEN OLD.allow_weather AND NOT NEW.allow_weather THEN 'weather' END,
    CASE WHEN OLD.allow_location AND NOT NEW.allow_location THEN 'location' END,
    CASE WHEN OLD.allow_google AND NOT NEW.allow_google THEN 'google' END
  ],NULL);
BEGIN
  IF cardinality(withdrawn)>0 THEN
    UPDATE public.turns t SET status='cancelled'
    FROM public.browser_turn_jobs j WHERE j.profile_id=NEW.id AND t.profile_id=j.profile_id
      AND t.id=j.turn_id AND t.status IN ('pending','running') AND j.cached_access && withdrawn;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_revoke_browser_cache() FROM PUBLIC;
CREATE TRIGGER revoke_browser_cache AFTER UPDATE ON public.profiles FOR EACH ROW
  WHEN ((OLD.memory_enabled,OLD.memory_edited_at,OLD.allow_workspace,OLD.allow_images,OLD.allow_weather,
    OLD.allow_location,OLD.allow_google) IS DISTINCT FROM
    (NEW.memory_enabled,NEW.memory_edited_at,NEW.allow_workspace,NEW.allow_images,NEW.allow_weather,
    NEW.allow_location,NEW.allow_google))
  EXECUTE FUNCTION public.sammy_revoke_browser_cache();

-- Don't resume a snapshot that lost access before this upgrade.
UPDATE public.turns t SET status='cancelled'
FROM public.browser_turn_jobs j JOIN public.profiles p ON p.id=j.profile_id
WHERE t.id=j.turn_id AND t.profile_id=p.id AND t.status IN ('pending','running')
  AND (('memory'=ANY(j.cached_access) AND (NOT p.memory_enabled OR p.memory_edited_at>t.created_at))
    OR ('project'=ANY(j.cached_access) AND NOT p.allow_workspace)
    OR ('image_read'=ANY(j.cached_access) AND NOT (p.allow_workspace OR p.allow_images))
    OR ('weather'=ANY(j.cached_access) AND NOT p.allow_weather)
    OR ('location'=ANY(j.cached_access) AND NOT p.allow_location)
    OR ('google'=ANY(j.cached_access) AND NOT p.allow_google));
