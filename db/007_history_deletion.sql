-- Deleting a long conversation checks these incoming self-references
-- for every removed turn. Ordinary messages have none of these fields.
CREATE INDEX turns_project_input_reference ON public.turns (project_input_turn_id, profile_id)
  WHERE project_input_turn_id IS NOT NULL;
CREATE INDEX turns_retry_request_reference ON public.turns (retry_request_id, profile_id)
  WHERE retry_request_id IS NOT NULL;
CREATE INDEX turns_project_retry_reference ON public.turns (project_retry_of)
  WHERE project_retry_of IS NOT NULL;
