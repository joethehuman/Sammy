-- Revocation is final for queued work. A later opt-in authorizes new
-- requests only. Keep delivered files, saved versions and cleanup jobs.
DROP TRIGGER revoke_pending_pdfs ON public.profiles;
DROP FUNCTION public.sammy_revoke_pending_pdfs();
DROP FUNCTION public.sammy_revoke_pdfs_for_profile(uuid);

CREATE FUNCTION public.sammy_cancel_disabled_work(target uuid) RETURNS void
LANGUAGE sql SET search_path=pg_catalog AS $$
  -- The status transition also clears the private review draft. Clearing
  -- the lease prevents an already-running worker from publishing old bytes.
  WITH stopped AS (
    UPDATE public.family_items i SET status='failed', media_failure='cancelled',
      job_input=NULL, edit_request=NULL, lease_until=NULL, lease_token=NULL
    FROM public.profiles p
    WHERE i.profile_id=p.id AND (target IS NULL OR p.id=target)
      AND i.status='pending' AND i.kind IN ('image','pdf')
      AND ((i.kind='pdf' AND NOT p.allow_workspace)
        OR (i.origin='web' AND NOT p.allow_web)
        OR ((i.origin='generated' OR i.edit_request->>'kind' IN ('image','photo_pdf')) AND NOT p.allow_images))
    RETURNING i.id,i.profile_id,i.kind,p.allow_workspace
  )
  -- Preserve the existing file-permission receipt on the originating turn.
  UPDATE public.turns t SET tool_outcomes=t.tool_outcomes||
    '[{"tool":"pdf","outcome":"Parental controls have turned off file creation."}]'::jsonb
    FROM stopped s
    WHERE t.profile_id=s.profile_id AND s.kind='pdf' AND NOT s.allow_workspace
      AND (t.id=s.id OR t.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',s.id)));

  -- A project can have a completed turn while its Google write still awaits
  -- review or dispatch. Leave unrelated chat approvals and connections alone.
  UPDATE public.google_workspace_actions a
    SET status=CASE WHEN a.dispatched_at IS NULL THEN 'declined' ELSE 'unknown' END,
        arguments=NULL
    FROM public.turns t JOIN public.profiles p ON p.id=t.profile_id
    WHERE a.turn_id=t.id AND a.profile_id=p.id AND (target IS NULL OR p.id=target)
      AND a.status IN ('pending','running') AND NOT p.allow_workspace
      AND (t.origin_turn_id IS NOT NULL OR t.workspace_turn);
$$;
REVOKE ALL ON FUNCTION public.sammy_cancel_disabled_work(uuid) FROM PUBLIC;

CREATE FUNCTION public.sammy_revoke_pending_work() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.sammy_cancel_disabled_work(NEW.id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_revoke_pending_work() FROM PUBLIC;

CREATE TRIGGER revoke_pending_work AFTER UPDATE ON public.profiles
  FOR EACH ROW WHEN ((OLD.allow_workspace AND NOT NEW.allow_workspace)
    OR (OLD.allow_images AND NOT NEW.allow_images) OR (OLD.allow_web AND NOT NEW.allow_web))
  EXECUTE FUNCTION public.sammy_revoke_pending_work();

-- Include pending work whose permission was already off before this upgrade.
SELECT public.sammy_cancel_disabled_work(NULL);

-- A pairing starts anonymously. Approval and a subsequent claim must refer
-- to the same household owner and a profile that still permits devices.
CREATE POLICY owner_pairing_assignment ON public.device_pairings AS RESTRICTIVE FOR UPDATE
  WITH CHECK (profile_id IS NULL OR (
    approved_by=public.sammy_owner() AND EXISTS (
      SELECT FROM public.profiles p WHERE p.id=device_pairings.profile_id
        AND p.allow_devices AND public.sammy_admin_of(p.household_id))));
