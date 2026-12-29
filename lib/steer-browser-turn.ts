import type { PoolClient } from "pg";
import type { BrowserTurnProgress } from "./browser-turn-state";
import { ConversationResearch } from "./conversation-research";
import { familyQuestion } from "./family-policy";
import { googleContinuationId } from "./google-workspace";
import type { ToolRead } from "./family-tools";
import { attachmentError, projectFileSlots } from "./workspace-files";

// Caller holds the profile lock used by liveTurn, Stop and publication.
// A browser job exists only until the foreground decision commits.
export async function steerBrowserTurn(
  client: PoolClient,
  request: {
    profile: string;
    conversation: string;
    revision: number;
    target: string;
    id: string;
    question: string;
    files: File[];
  },
) {
  const { profile, conversation, revision, target, id, files } = request;
  const {
    rows: [turn],
  } = await client.query<{
    question: string;
    workspace_turn: boolean;
    private_google: boolean;
    original: boolean;
    progress: BrowserTurnProgress | null;
    reads: Record<string, ToolRead | null>;
  }>(
    `SELECT t.question,t.workspace_turn,t.private_google,t.asset_ref IS NOT NULL AS original,j.progress,j.reads
      FROM turns t JOIN browser_turn_jobs j ON j.turn_id=t.id AND j.profile_id=t.profile_id
      JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
      WHERE t.id=$1 AND t.profile_id=$2 AND t.conversation_id=$3 AND t.context_revision=$4
        AND (t.family_display_question IS NULL OR t.family_display_question=t.question)
        AND NOT c.archived AND t.status='running' AND t.deadline>clock_timestamp()
        AND j.worker_version<>4 AND t.origin_turn_id IS NULL AND t.voice_attempt_id IS NULL AND t.reply_withdrawn_at IS NULL
      FOR UPDATE OF t,j`,
    [target, profile, conversation, revision],
  );
  if (!turn || googleContinuationId(turn.question)) return { notice: "reply-finished" };
  const question = familyQuestion(turn.question + "\n\n" + request.question);
  if (!question) return { notice: "reply-too-long" };
  if (files.length) {
    if (turn.private_google) return { notice: "private-files" };
    const saved = await client.query<{ name: string; size: number; position: number }>(
      `SELECT name,octet_length(content) AS size,position FROM chat_files
        WHERE profile_id=$1 AND turn_id=$2 AND NOT output ORDER BY position`,
      [profile, target],
    );
    if (attachmentError([...saved.rows, ...files])) return { notice: "invalid-files" };
    if (turn.original && saved.rows.length + files.length >= projectFileSlots)
      return { notice: "original-file-limit" };
    let position = saved.rows.at(-1)?.position ?? -1;
    for (const file of files)
      await client.query(
        "INSERT INTO chat_files(profile_id,turn_id,name,position,content) VALUES($1,$2,$3,$4,$5)",
        [profile, target, file.name, ++position, Buffer.from(await file.arrayBuffer())],
      );
  }

  // Retain evidence and lookup reservations, including a result committed
  // between the last checkpoint and this correction. Drop the stale proposal.
  const progress = turn.progress;
  if (progress) {
    const key = "decision-" + progress.step;
    if (progress.pending?.decision && Object.hasOwn(turn.reads, key)) {
      const effort = new ConversationResearch(progress.research);
      effort.attempt(progress.pending.decision);
      effort.observations.push(
        turn.reads[key] ?? { sources: [], message: "A lookup was interrupted by the correction." },
      );
      progress.research = effort.snapshot();
    }
    progress.step++;
    delete progress.pending;
    progress.privateGoogle = turn.private_google;
  }
  const workspace = turn.workspace_turn || files.length > 0;
  await client.query(
    `UPDATE turns SET question=$2,reply_preview=NULL,workspace_turn=$3,
    browser_steer_ids=array_append(browser_steer_ids,$4::uuid),
    browser_message_offsets=array_append(browser_message_offsets,$5::int) WHERE id=$1`,
    [target, question, workspace, id, turn.question.length + 2],
  );
  // Revoking the claim fences every old write, even on a different replica.
  // Rebuild the input and review from the revised text on the same deadline.
  await client.query(
    `UPDATE browser_turn_jobs SET worker_version=5,claim_token=NULL,due=clock_timestamp(),
    context=NULL,progress=$2,prompts='{}',reviews='{}' WHERE turn_id=$1`,
    [target, progress],
  );
  return { question, workspace };
}
