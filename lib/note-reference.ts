import { projectHandoffSql, textHandoffSql } from "./project-status";
import { directMediaStatusSql, directMediaReceiptSql } from "./media-status-sql";
import type { MediaStatus } from "./media-status";
import type { PoolClient } from "pg";
import type { Turn } from "./family-context";
import { familySafeText } from "./family-policy";
import type { ToolSource } from "./family-tools";
import { uuid } from "./household";

type Source = Pick<Turn, "conversation_id" | "context_revision"> &
  Partial<Pick<Turn, "origin_turn_id" | "conversation_mode" | "private_google" | "google_member_id" | "voice">>;
type HistoryRow = {
  time?: Date;
  pending: boolean;
  media_status?: MediaStatus | null;
  media_receipt: boolean;
  handoff: string | null;
  tool_outcomes: Turn["tool_outcomes"];
  id: string;
  question: string;
  answer: string;
  workspace_turn: boolean;
  tool_sources: ToolSource[];
  note_item_id: string | null;
  note_title: string | null;
};

export async function recentReplies(client: PoolClient, profile: string, turn: Source, replyId?: string) {
  const scope = [
    profile,
    turn.conversation_id,
    turn.context_revision,
    turn.conversation_mode === "managed",
    Boolean(turn.private_google),
    turn.google_member_id ?? null,
  ];
  const result = await client.query<HistoryRow>(
    `SELECT t.id,t.created_at AS time,t.memory_request IS NOT NULL AS pending,
       CASE WHEN $4 THEN coalesce(t.family_display_question,t.question) ELSE t.question END AS question,
       CASE WHEN $4 THEN t.family_display_answer ELSE t.answer END AS answer,t.workspace_turn,t.tool_outcomes,t.tool_sources,t.note_item_id,i.title AS note_title,
       ${projectHandoffSql} AS handoff, ${directMediaStatusSql} AS media_status, ${directMediaReceiptSql} AS media_receipt
     FROM turns t LEFT JOIN family_items i ON i.id=t.note_item_id AND i.profile_id=t.profile_id
       AND i.kind='note' AND i.status='ready'
     WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND t.status='complete' AND t.reply_withdrawn_at IS NULL
       ${turn.origin_turn_id ? "AND t.project_discussion_for IS NULL AND NOT t.private_google" : ""}
       ${replyId ? "" : `AND NOT ${textHandoffSql} AND t.id IS DISTINCT FROM $7::uuid`}
       AND (NOT $4 OR t.family_display_answer IS NOT NULL)
       AND (NOT t.private_google OR ($5 AND t.google_member_id=$6))
       ${replyId ? "AND t.id=$7" : "ORDER BY t.created_at DESC,t.id DESC LIMIT 8"}`,
    [...scope, replyId || turn.origin_turn_id || null],
  );
  return result.rows.reverse();
}

export type NoteReference = {
  sourceId: string | null;
  sourceQuestion?: string;
  itemId: string | null;
  title: string;
  text: string;
};

// Live assistant messages have their own IDs, separate from turns. Re-read
// the full reply under the member's current revision before and after review.
async function spokenNote(
  client: PoolClient,
  profile: string,
  turn: Source,
  command: Record<string, unknown>,
): Promise<NoteReference | null> {
  if (!turn.voice || turn.private_google || turn.conversation_mode !== "managed") return null;
  const scope = [profile, turn.conversation_id, turn.context_revision];
  const {
    rows: [message],
  } = await client.query<{ body: string }>(
    `SELECT m.body FROM device_call_messages m JOIN device_calls c ON c.id=m.call_id
     WHERE c.profile_id=$1 AND c.conversation_id=$2 AND c.context_revision=$3
       AND m.id=$4 AND m.role='assistant' AND m.state='complete' FOR SHARE OF m`,
    [...scope, command.replyId],
  );
  if (!message) return null;
  const text = command.excerpt === undefined ? message.body : command.excerpt;
  if (!familySafeText(text, 6000) || !message.body.includes(text)) return null;
  const {
    rows: [item],
  } = await client.query<{ id: string; title: string }>(
    `SELECT i.id,i.title FROM family_items i JOIN turns t ON t.profile_id=i.profile_id AND t.note_item_id=i.id
     WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND i.body=$4
       AND NOT t.private_google AND NOT i.private_google AND i.kind='note' AND i.status='ready'
     ORDER BY i.created_at,i.id LIMIT 1 FOR SHARE OF i`,
    [...scope, text],
  );
  const title = familySafeText(command.title, 180)
    ? command.title.trim()
    : text.trim().split("\n")[0].slice(0, 180);
  return { sourceId: null, itemId: item?.id ?? null, title: item?.title ?? title, text };
}
export async function resolveNoteReference(
  client: PoolClient,
  profile: string,
  turn: Source,
  command: Record<string, unknown>,
): Promise<NoteReference | null> {
  if (typeof command.replyId !== "string" || !uuid.test(command.replyId)) return null;
  const [source] = await recentReplies(client, profile, turn, command.replyId);
  if (!source) return spokenNote(client, profile, turn, command);
  const excerpt = command.excerpt;
  if (excerpt !== undefined && (!familySafeText(excerpt, 6000) || !source.answer.includes(excerpt)))
    return null;

  const origin = { sourceId: source.id, sourceQuestion: source.question };
  const text = typeof excerpt === "string" ? excerpt : source.answer;
  type Item = { id: string; title: string; body: string };
  if (source.note_item_id) {
    const {
      rows: [item],
    } = await client.query<Item>(
      `SELECT id,title,body FROM family_items
       WHERE profile_id=$1 AND id=$2 AND kind='note' AND status='ready' AND NOT private_google FOR SHARE`,
      [profile, source.note_item_id],
    );
    // The receipt can outlive a deleted note. Never save the receipt itself.
    if (!item) return null;
    if (text === source.answer || text === item.body)
      return { ...origin, itemId: item.id, title: item.title, text: item.body };
    if (!item.body.includes(text)) return null;
  }
  if (!familySafeText(text, 6000)) return null;
  const {
    rows: [existing],
  } = await client.query<Item>(
    `SELECT id,title,body FROM family_items WHERE profile_id=$1 AND kind='note' AND status='ready'
     AND note_source_turn_id=$2 AND body=$3 AND NOT private_google ORDER BY created_at,id LIMIT 1 FOR SHARE`,
    [profile, source.id, text],
  );
  if (existing) return { ...origin, itemId: existing.id, title: existing.title, text: existing.body };
  const title = familySafeText(command.title, 180)
    ? command.title.trim()
    : text
        .trim()
        .split("\n")[0]
        .replace(/^#{1,6}[ \t]+(?=\S)/, "")
        .slice(0, 180);
  return { ...origin, itemId: null, title, text };
}
