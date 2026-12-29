-- Display copies are not evidence of review. An answer can remain visible
-- during an outage, and a local refusal can populate both display fields.
-- Store only successful checks for the current text, never the provider input.
ALTER TABLE public.turns
  ADD COLUMN typed_question_approved boolean NOT NULL DEFAULT false,
  ADD COLUMN web_reply_approved boolean NOT NULL DEFAULT false;

-- Keep earlier turns unverified. Publish the positive reply bit atomically
-- with the answer. A later change, even one followed by a restore, retires it.
CREATE FUNCTION public.sammy_retire_chat_review() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.question IS DISTINCT FROM OLD.question THEN
    NEW.typed_question_approved := false;
    NEW.web_reply_approved := false;
  END IF;
  IF OLD.web_reply_approved AND NEW.answer IS DISTINCT FROM OLD.answer THEN
    NEW.web_reply_approved := false;
  END IF;
  IF NEW.status <> 'complete' OR NEW.reply_withdrawn_at IS NOT NULL OR NEW.private_google THEN
    NEW.web_reply_approved := false;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_retire_chat_review() FROM PUBLIC;
CREATE TRIGGER retire_chat_review
  BEFORE UPDATE OF question, answer, status, reply_withdrawn_at, private_google ON public.turns
  FOR EACH ROW EXECUTE FUNCTION public.sammy_retire_chat_review();

CREATE INDEX turns_reviewed_chat ON public.turns(profile_id)
  WHERE typed_question_approved AND web_reply_approved;
