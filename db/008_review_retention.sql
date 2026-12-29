-- Keep the established 90-day window for existing households and archives.
-- New households start at 30 days. Zero disables only the owner's archive.
ALTER TABLE public.households ADD COLUMN reply_review_days smallint NOT NULL DEFAULT 90
  CHECK (reply_review_days IN (0,7,30,90));
ALTER TABLE public.households ALTER COLUMN reply_review_days SET DEFAULT 30;

-- A reply's lifetime can shrink but never grow. Recomputing from UTC keeps
-- the cutoff at an exact number of hours across clock changes and restores.
ALTER TABLE public.reply_reviews
  ADD COLUMN retention_days smallint NOT NULL DEFAULT 90 CHECK (retention_days IN (7,30,90)),
  ADD COLUMN expires_at timestamptz GENERATED ALWAYS AS (
    ((created_at AT TIME ZONE 'UTC') + make_interval(hours => retention_days * 24)) AT TIME ZONE 'UTC'
  ) STORED;
ALTER TABLE public.reply_reviews ALTER COLUMN retention_days DROP DEFAULT;
DROP INDEX public.reply_reviews_expiration;
CREATE INDEX reply_reviews_expiration ON public.reply_reviews (expires_at);

-- A call can end before its final review arrives. Accept the first late
-- verdict, including when the archive is off, but never create a second
-- record from a replay after deletion. The marker carries no review text.
ALTER TABLE public.device_call_messages ADD COLUMN review_finalized boolean NOT NULL DEFAULT false;
UPDATE public.device_call_messages SET review_finalized=true WHERE state='withdrawn' AND role='assistant';
CREATE FUNCTION public.sammy_claim_speech_review(message uuid) RETURNS boolean
LANGUAGE sql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH claimed AS (
    UPDATE public.device_call_messages m SET review_finalized=true
    FROM public.device_calls c JOIN public.profiles p ON c.profile_id=p.id
    WHERE m.id=message AND m.call_id=c.id AND m.state='withdrawn' AND m.role='assistant'
      AND NOT m.review_finalized AND c.context_revision=p.context_revision
      AND public.sammy_owner() IS NULL AND p.id=public.sammy_profile()
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM claimed)
$$;
REVOKE ALL ON FUNCTION public.sammy_claim_speech_review(uuid) FROM PUBLIC;

-- Avoid preparing sensitive evidence at all when the archive is off. This
-- helper reveals only the current profile's retention choice. The trigger
-- below is authoritative even when a caller omits the preliminary check.
CREATE FUNCTION public.sammy_reply_review_days() RETURNS smallint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT h.reply_review_days FROM public.profiles p
    JOIN public.households h ON h.id=p.household_id WHERE p.id=public.sammy_profile()
$$;
REVOKE ALL ON FUNCTION public.sammy_reply_review_days() FROM PUBLIC;

-- Profile-scoped writers do not have direct access to their household.
-- Hold a shared lock until commit so a simultaneous reduction must include
-- this row. Skipping an archive must never block withdrawal of the reply.
CREATE FUNCTION public.sammy_set_reply_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  SELECT h.reply_review_days INTO NEW.retention_days
    FROM public.profiles p JOIN public.households h ON h.id=p.household_id
    WHERE p.id=NEW.profile_id FOR SHARE OF h NOWAIT;
  IF NEW.retention_days IS NULL OR NEW.retention_days=0 THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_set_reply_retention() FROM PUBLIC;
CREATE TRIGGER set_reply_retention BEFORE INSERT ON public.reply_reviews
  FOR EACH ROW EXECUTE FUNCTION public.sammy_set_reply_retention();

-- Manual deletion, like deleting the source conversation, does not turn
-- the deleted feedback into new summary data.
CREATE FUNCTION public.sammy_shorten_reply_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public.reply_reviews r USING public.profiles p
    WHERE p.household_id=NEW.id AND p.id=r.profile_id
      AND (NEW.reply_review_days=0 OR r.expires_at<=statement_timestamp()
        OR r.created_at<=statement_timestamp()-make_interval(hours => NEW.reply_review_days * 24));
  IF NEW.reply_review_days>0 THEN
    UPDATE public.reply_reviews r SET retention_days=NEW.reply_review_days
      FROM public.profiles p WHERE p.household_id=NEW.id AND p.id=r.profile_id
        AND r.retention_days>NEW.reply_review_days;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.sammy_shorten_reply_retention() FROM PUBLIC;
CREATE TRIGGER shorten_reply_retention AFTER UPDATE OF reply_review_days ON public.households
  FOR EACH ROW WHEN (NEW.reply_review_days<OLD.reply_review_days)
  EXECUTE FUNCTION public.sammy_shorten_reply_retention();

-- Keep the original owner, profile, source, context and private-Google checks.
-- No expired row may be read or rated, even before the next cleanup pass.
ALTER POLICY reply_owner_read ON public.reply_reviews
  USING (expires_at>statement_timestamp() AND
         public.sammy_review_access(profile_id,turn_id,message_id,created_at));
ALTER POLICY reply_owner_rate ON public.reply_reviews
  USING (expires_at>statement_timestamp() AND
         public.sammy_review_access(profile_id,turn_id,message_id,created_at));

CREATE OR REPLACE FUNCTION public.sammy_expire_reply_reviews() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH expired AS (
    DELETE FROM public.reply_reviews WHERE id IN (
      SELECT id FROM public.reply_reviews WHERE expires_at<=statement_timestamp()
      ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED)
    RETURNING created_at,verdict,assessment
  )
  INSERT INTO public.reply_review_totals AS previous(month,verdict,assessment,total)
    SELECT date_trunc('month',created_at AT TIME ZONE 'UTC')::date,verdict,coalesce(assessment,'unrated'),count(*)
      FROM expired GROUP BY 1,2,3
    ON CONFLICT(month,verdict,assessment) DO UPDATE SET total=previous.total+excluded.total;
$$;
REVOKE ALL ON FUNCTION public.sammy_expire_reply_reviews() FROM PUBLIC;
