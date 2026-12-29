-- Each profile has at most one outstanding authorization. Only a random
-- identifier is stored here. OAuth state and verifier stay in the sealed
-- browser cookie. A later attempt, service save or disconnect supersedes it.
ALTER TABLE public.profiles ADD COLUMN google_consent_id uuid;

-- A prior release could retain private reads across a disconnect. A queued
-- private reply has no reliable binding to the current service selection.
-- Keep completed chat history and ordinary in-progress work.
UPDATE public.turns t SET status='cancelled',reply_preview=NULL
  WHERE t.status IN ('pending','running') AND (t.private_google OR EXISTS (
    SELECT FROM public.browser_turn_jobs j
    WHERE j.profile_id=t.profile_id AND j.turn_id=t.id AND 'google'=ANY(j.cached_access)));
