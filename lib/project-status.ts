export { projectLabels, projectMessage, projectAcceptance, type ProjectStatus } from "./project-display";

// The DB expiry trigger (094) writes this reason. A different failure doesn't
// become a timeout just because time has passed since the job ended.
export const workspaceDeadlineMessage = "The project ran out of time before it could finish.";

// An invalid or missing inline receipt must never turn into a member question.
// Check the app's stored approval link, not the text of the member's message.
export const googleQuestionSql = `(EXISTS (SELECT FROM google_workspace_actions a
  WHERE a.profile_id=j.profile_id AND a.turn_id=j.id AND a.inline_approval)
  OR starts_with(btrim(j.family_display_answer),'[Review Google request](/account/google?approval='))`;

// j is a specific workspace attempt, c its thread. Read the public phase
// written by the worker, never its private submission or continuation.
export const projectStageSql = `CASE
  WHEN j.private_google OR j.reply_withdrawn_at IS NOT NULL OR c.private_google_title
    OR c.project_title IS NULL THEN 'unavailable'
  WHEN c.archived THEN 'archived'
  WHEN NOT EXISTS (SELECT FROM profiles member WHERE member.id=j.profile_id
    AND member.context_revision=j.context_revision AND member.allow_workspace) THEN 'unavailable'
  WHEN j.status='cancelled' OR j.tool_outcomes @> '[{"tool":"project","stopped":true}]'::jsonb THEN 'cancelled'
  WHEN (j.status IN ('pending','running') AND j.deadline<=now()) OR
    (j.status='failed' AND j.project_failure='${workspaceDeadlineMessage}') THEN 'expired'
  WHEN j.status='failed' THEN 'failed'
  WHEN j.status IN ('pending','running') THEN CASE
    WHEN j.project_phase IN ('Checking the project file.','Checking the result for delivery.',
      'Waiting to finish checking your result.') THEN 'review'
    WHEN j.project_phase IN ('Waiting to get started…','Waiting for Sammy helper to be available again.',
      'Waiting for the project service to recover.','Waiting for a project computer to become available.',
      'Waiting for the game computer to become available.') THEN 'queued'
    WHEN j.project_phase IS NULL AND j.project_progress_at IS NULL THEN 'queued'
    ELSE 'running' END
  WHEN j.status<>'complete' OR nullif(btrim(j.family_display_answer),'') IS NULL THEN 'unconfirmed'
  WHEN j.project_waiting_for_input THEN coalesce((
    SELECT CASE
      WHEN account.profile_id IS NULL OR EXISTS (
        SELECT FROM turns s WHERE s.profile_id=j.profile_id AND s.steers_turn_id=j.id AND s.created_at>j.answered_at
      ) THEN 'unconfirmed'
      WHEN a.status='pending' AND a.expires_at<=now() AND a.reviewed_by IS NULL THEN 'approval_expired'
      WHEN a.expires_at<=now() OR (a.status='running' AND a.started_at<now()-interval '2 minutes') THEN 'unconfirmed'
      WHEN a.status='pending' AND a.draft_reviewed AND a.reviewed_by IS NULL THEN 'approval'
      WHEN a.status IN ('pending','running') AND NOT a.draft_reviewed THEN 'google_review'
      WHEN a.status IN ('pending','running') THEN 'google_running'
      ELSE 'unconfirmed' END
    FROM google_workspace_actions a LEFT JOIN google_workspace_accounts account
      ON account.profile_id=a.profile_id AND account.member_id=a.member_id AND account.connection_id=a.connection_id
      AND NOT account.needs_reauth AND a.product=ANY(account.services)
    WHERE a.turn_id=j.id AND a.profile_id=j.profile_id AND a.context_revision=j.context_revision
      AND a.conversation_id=j.conversation_id AND a.member_id=j.google_member_id AND a.inline_approval
      AND j.answer=j.family_display_answer AND j.family_display_answer='[Review Google request](/account/google?approval='||a.id::text||')'
  ),CASE WHEN ${googleQuestionSql} THEN 'unconfirmed' ELSE 'waiting' END)
  WHEN EXISTS (SELECT FROM chat_files f WHERE f.turn_id=j.id AND f.profile_id=j.profile_id
    AND f.output AND f.family_preview_approved AND f.family_display_name IS NOT NULL) THEN 'published'
  WHEN j.tool_outcomes @> '[{"tool":"project","code":true}]'::jsonb THEN 'code'
  ELSE 'reply' END`;

// Select the attempt before testing visibility. A withdrawn latest attempt
// must never promote an older delivery to the status of the new request.
export const latestProjectSql = `SELECT j.* FROM turns j WHERE j.profile_id=$1
  AND j.conversation_id=$2 AND j.context_revision=$3 AND (j.origin_turn_id IS NOT NULL OR j.version_copy)
  AND j.workspace_turn ORDER BY j.created_at DESC,j.id DESC LIMIT 1`;

// This projection works for a handoff bound to one child and for a fresh
// status question bound to the newest attempt. A reviewed description may
// differ from the original. The output needs its own publication approval.
export const projectDetailsSql = `jsonb_build_object('stage',${projectStageSql},'file',(
  SELECT jsonb_build_object('current',v.id=j.id,'saved',NOT f.hidden_from_saved,'game',f.name ~* '[.]gbc?$')
  FROM turns v JOIN chat_files f ON f.turn_id=v.id AND f.profile_id=v.profile_id
  WHERE v.profile_id=j.profile_id AND v.conversation_id=j.conversation_id
    AND v.context_revision=j.context_revision AND (v.created_at,v.id)<=(j.created_at,j.id)
    AND v.workspace_turn AND (v.origin_turn_id IS NOT NULL OR v.version_copy) AND v.status='complete'
    AND NOT v.project_waiting_for_input AND NOT v.private_google AND v.reply_withdrawn_at IS NULL
    AND v.family_display_answer IS NOT NULL AND f.output AND f.family_preview_approved
    AND f.family_display_name IS NOT NULL
  ORDER BY v.created_at DESC,v.id DESC,f.position,f.id LIMIT 1))`;

// Use the same attempt, permissions and reviewed question on web and Live.
export function recentProjectAttempt(revision: "$2" | "$3") {
  return `SELECT j.id,j.family_display_answer,${projectStageSql} AS stage FROM turns j
    WHERE j.profile_id=c.profile_id AND j.conversation_id=c.id AND j.context_revision=${revision}
      AND j.workspace_turn AND (j.origin_turn_id IS NOT NULL OR j.version_copy)
    ORDER BY j.created_at DESC,j.id DESC LIMIT 1`;
}

// A historical acceptance is not a progress report. The current state is
// supplied separately by the visible projects list, including Live updates.
export const projectHandoffSql = `CASE WHEN t.project_failed_at IS NULL AND t.family_display_answer=t.answer
  THEN (SELECT j.conversation_id FROM turns j WHERE j.origin_turn_id=t.id AND j.profile_id=t.profile_id
    AND j.context_revision=t.context_revision AND j.workspace_turn) END`;

// In a single-message, text-only handoff within a web thread the job already
// shows progress and owns the answer. Keep the receipt in storage. Steering,
// answers to open questions, bundled messages and file work keep their replies.
export const textHandoffSql = `(t.voice_attempt_id IS NULL AND t.browser_message_offsets IS NULL
  AND t.project_answer_to IS NULL AND t.project_failed_at IS NULL AND t.reply_withdrawn_at IS NULL
  AND t.family_display_answer IS NOT NULL AND t.family_display_answer=t.answer
  AND t.tool_outcomes @> '[{"tool":"project","acknowledged":true}]'::jsonb
  AND EXISTS (SELECT FROM turns j WHERE j.origin_turn_id=t.id AND j.profile_id=t.profile_id
    AND j.conversation_id=t.conversation_id AND j.context_revision=t.context_revision
    AND j.workspace_turn AND j.requested_output IS NULL AND j.asset_ref IS NULL
    AND NOT j.private_google AND j.reply_withdrawn_at IS NULL
    AND NOT EXISTS (SELECT FROM chat_files f WHERE f.profile_id=j.profile_id AND f.turn_id=j.id)))`;
