-- The shared lookup budget includes weather, saved items and local recall.
-- Only a web operation, a web-dependent source or a web request on the
-- project computer should make an unfinished turn depend on web access.
-- Before this migration, persisted sources had no explicit flag on most
-- foreground turns. Keep their restrictions unless only weather was used.
UPDATE public.turns SET checkpoint_web=true
  WHERE status IN ('pending','running') AND checkpoint_web IS NOT TRUE
    AND tool_sources <> '[]'::jsonb
    AND (NOT tool_outcomes @> '[{"tool":"weather"}]'::jsonb
      OR tool_outcomes @> '[{"tool":"search"}]'::jsonb
      OR tool_outcomes @> '[{"tool":"read"}]'::jsonb);

CREATE OR REPLACE FUNCTION public.sammy_change_profile_tools() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  web_removed boolean := OLD.allow_web AND NOT NEW.allow_web;
  images_removed boolean := OLD.allow_images AND NOT NEW.allow_images;
  projects_removed boolean := OLD.allow_workspace AND NOT NEW.allow_workspace;
BEGIN
  UPDATE public.turns t SET status='cancelled'
    WHERE t.profile_id=OLD.id AND t.status IN ('pending','running') AND (
      (projects_removed AND t.workspace_turn)
      OR (web_removed AND t.checkpoint_web)
      OR (images_removed AND t.checkpoint_images)
      OR EXISTS (SELECT FROM public.workspace_jobs j WHERE j.turn_id=t.id AND j.profile_id=t.profile_id
        AND ((web_removed AND j.web_requests <> '{}'::jsonb)
          OR (images_removed AND j.illustrations <> '{}'::jsonb))));
  RETURN NEW;
END $$;

-- apply_profile_access computes the effective permissions before this runs.
DROP TRIGGER change_profile_tools ON public.profiles;
CREATE TRIGGER change_profile_capabilities BEFORE UPDATE ON public.profiles
  FOR EACH ROW WHEN ((OLD.allow_workspace AND NOT NEW.allow_workspace)
    OR (OLD.allow_images AND NOT NEW.allow_images) OR (OLD.allow_web AND NOT NEW.allow_web))
  EXECUTE FUNCTION public.sammy_change_profile_tools();
