import type { PoolClient } from "pg";
import type { ToolSource } from "./family-tools";

type ProjectThread = { conversation_id: string; context_revision: number; allow_web?: boolean };

export async function projectThreadContext(
  client: PoolClient,
  profile: string,
  turn: ProjectThread,
  current?: string,
) {
  const args = [profile, turn.conversation_id, turn.context_revision, current ?? null];
  const {
    rows: [original],
  } = await client.query<{ id: string; question: string; brief: string | null }>(
    `SELECT attempt.id, coalesce(parent.family_display_question,parent.question) AS question, attempt.project_brief AS brief
     FROM turns attempt JOIN turns parent ON parent.id=attempt.origin_turn_id
       AND parent.profile_id=attempt.profile_id AND parent.context_revision=attempt.context_revision
     WHERE attempt.profile_id=$1 AND attempt.conversation_id=$2 AND attempt.context_revision=$3
       AND attempt.reply_withdrawn_at IS NULL AND parent.reply_withdrawn_at IS NULL
       AND attempt.workspace_turn AND NOT attempt.private_google AND NOT parent.private_google
       AND ($4::uuid IS NULL OR attempt.id<>$4)
     ORDER BY attempt.created_at,attempt.id LIMIT 1`,
    args,
  );
  if (!original) return;

  const { rows: instructions } = await client.query<{ question: string; brief: string | null }>(
    `SELECT CASE WHEN job.origin_turn_id=instruction.id THEN coalesce(job.family_display_question,job.question)
                 ELSE coalesce(instruction.family_display_question,instruction.question) END AS question,
       CASE WHEN job.origin_turn_id=instruction.id THEN job.project_brief ELSE instruction.project_brief END AS brief
     FROM turns job JOIN turns instruction
       ON (instruction.id=job.origin_turn_id OR instruction.steers_turn_id=job.id)
       AND instruction.profile_id=job.profile_id AND instruction.context_revision=job.context_revision
     WHERE job.profile_id=$1 AND job.conversation_id=$2 AND job.context_revision=$3
       AND job.workspace_turn AND job.origin_turn_id IS NOT NULL
       AND NOT job.private_google AND NOT instruction.private_google
       AND job.reply_withdrawn_at IS NULL AND instruction.reply_withdrawn_at IS NULL
       AND ($4::uuid IS NULL OR job.id<>$4)
       AND (job.id<>$5 OR instruction.steers_turn_id=job.id)
     ORDER BY instruction.created_at DESC,instruction.id DESC LIMIT 12`,
    [...args, original.id],
  );

  const { rows: previous } = await client.query<{
    answer: string | null;
    status: string;
    tool_sources: ToolSource[];
  }>(
    `SELECT family_display_answer AS answer,status,CASE WHEN $5 THEN tool_sources ELSE '[]'::jsonb END AS tool_sources
     FROM turns WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3
       AND workspace_turn AND (origin_turn_id IS NOT NULL OR version_copy) AND NOT private_google AND reply_withdrawn_at IS NULL
       AND status IN ('complete','failed','cancelled') AND ($4::uuid IS NULL OR id<>$4)
     ORDER BY created_at DESC,id DESC LIMIT 8`,
    [...args, Boolean(turn.allow_web)],
  );
  const evidence = new Map<string, ToolSource>();
  for (const item of previous) {
    for (const source of item.tool_sources) {
      const existing = evidence.get(source.url);
      if (!existing || (source.accessed && !existing.accessed)) evidence.set(source.url, source);
    }
  }

  return {
    brief: original.brief ?? original.question,
    originalRequest: original.question,
    instructions: instructions.reverse(),
    lastAttempt: previous[0]?.status,
    latestReviewedAnswer: previous.find((item) => item.status === "complete" && item.answer)?.answer,
    sources: [...evidence.values()].slice(0, 12),
  };
}
