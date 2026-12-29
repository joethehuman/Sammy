-- Extend the restricted login only after applying 002_household.sql.
-- Reset direct privileges on post-baseline tables as well as those listed
-- in runtime-grants.sql. Restores can include extra column grants.
REVOKE ALL PRIVILEGES ON public.instruction_revisions FROM :"runtime_role";
GRANT UPDATE (display_name,support_contact,privacy_url,confirmed_at,allow_weather,
  allow_location,allow_google,allow_dictation,allow_devices) ON public.households TO :"runtime_role";
GRANT UPDATE (age_band,permit_web,permit_images,permit_workspace,permit_weather,
  permit_location,permit_google,permit_dictation,permit_devices) ON public.profiles TO :"runtime_role";
GRANT SELECT,INSERT (household_id,profile_id,revision,restored_from,guidance,explanation)
  ON public.instruction_revisions TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_active_instructions() TO :"runtime_role";

-- Only household owners may change the reply archive window (008).
GRANT UPDATE (reply_review_days) ON public.households TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_reply_review_days(), public.sammy_claim_speech_review(uuid) TO :"runtime_role";

-- Profile note streaming is independently owner-controlled from 009.
GRANT UPDATE (stream_notes) ON public.profiles TO :"runtime_role";

-- A member or an owner acting on this profile can replace a consent attempt.
GRANT UPDATE (google_consent_id) ON public.profiles TO :"runtime_role";

-- Model-facing reads use the eligibility rules from 014. Settings still
-- needs the scoped underlying rows, including facts awaiting confirmation.
REVOKE ALL PRIVILEGES ON public.sammy_recall_memories FROM :"runtime_role";
GRANT SELECT ON public.sammy_recall_memories TO :"runtime_role";
