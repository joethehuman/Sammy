import { answerRoomSql } from "./project-inputs";
import { googleQuestionSql, projectDetailsSql, type ProjectStatus } from "./project-status";

// This is the admission snapshot under lock. Display data never authorizes Send.
export type ProjectTarget = {
  id: string;
  state: "running" | "waiting" | "approval" | "unavailable";
  phase: string | null;
  prompt: string | null;
  original: boolean;
  answerRoom: number | null;
};

export type ProjectInteraction = ProjectTarget & { status: ProjectStatus };

// Select the latest attempt first, even when it's no longer actionable or
// outside the transcript page. Never fall back to an earlier visible question.
// c is the scoped conversation. Only Send takes a lock (profile first).
export function projectInteractionSql(lock = false) {
  return `CASE WHEN NOT c.is_main AND c.project_title IS NOT NULL THEN (
    SELECT jsonb_build_object('id',j.id,'state',stage,
      'phase',CASE WHEN stage='running' THEN j.project_phase END,
      'original',stage='waiting' AND j.asset_ref IS NOT NULL,
      'answerRoom',CASE WHEN stage='waiting' THEN ${answerRoomSql} END,
      'prompt',CASE WHEN stage='waiting' THEN j.family_display_answer END
      ${
        lock
          ? ""
          : `, 'status',CASE WHEN stage='unavailable' THEN jsonb_build_object('stage','unavailable')
        ELSE ${projectDetailsSql} END`
      })
    FROM (
      SELECT t.*,p.allow_workspace
      FROM turns t JOIN profiles p ON p.id=t.profile_id AND p.context_revision=t.context_revision
      WHERE t.profile_id=c.profile_id AND t.conversation_id=c.id
        AND t.workspace_turn AND (t.origin_turn_id IS NOT NULL OR t.version_copy)
      ORDER BY t.created_at DESC,t.id DESC LIMIT 1 ${lock ? "FOR UPDATE OF t" : ""}
    ) j CROSS JOIN LATERAL (SELECT CASE
      WHEN c.archived OR c.private_google_title OR NOT j.allow_workspace OR j.private_google
        OR j.reply_withdrawn_at IS NOT NULL THEN 'unavailable'
      WHEN j.status='running' AND j.deadline>clock_timestamp() THEN 'running'
      WHEN j.status='complete' AND j.project_waiting_for_input THEN CASE
        WHEN ${googleQuestionSql} THEN 'approval'
        WHEN nullif(btrim(j.family_display_answer),'') IS NOT NULL THEN 'waiting'
        ELSE 'unavailable' END
      ELSE 'unavailable' END AS stage) state
    WHERE (j.status IN ('pending','running') AND j.deadline>clock_timestamp()) OR (j.status='complete' AND j.project_waiting_for_input)
  ) END`;
}
