import { memoryOrigins, rankedFacts } from "./memory-store";
import type { PoolClient } from "pg";
import type { Turn } from "./family-context";
import { familyAnswerLimit, familySafeText } from "./family-policy";
import { uuid } from "./household";
import { profileTimeZone } from "./profile-identity";

export type RecallEntry = {
  id: string;
  kind: "reply" | "saved" | "game" | "memory" | "speech" | "member";
  title: string;
  text: string;
};

type Conversation = Pick<Turn, "conversation_id" | "context_revision">;
const approvedReplies = `
  SELECT t.id, 'reply' AS kind,
    CASE WHEN t.family_display_question=t.question THEN t.family_display_question ELSE 'Earlier reply' END AS title,
    t.family_display_answer AS text, t.created_at
  FROM turns t
  WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3
    AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND NOT t.private_google
    AND t.family_display_answer IS NOT NULL AND t.family_display_answer<>'Reply hidden by family controls.'
`;
const savedNotes = `
  SELECT n.id, 'saved' AS kind, n.title, n.body AS text, n.created_at
  FROM family_items n
  WHERE n.profile_id=$1 AND n.kind='note' AND n.status='ready' AND NOT n.private_google
    AND n.body IS NOT NULL
`;

// Deliberate history lookup answers "what did I say?" without treating an
// old statement as a present-day preference. Only approved member messages
// from this profile, never helper instructions, private lanes or drafts.
const statementDate = `to_char(created_at AT TIME ZONE (SELECT ${profileTimeZone} FROM profiles p WHERE p.id=$1),'YYYY-MM-DD')`;
const memberStatements = `
  SELECT s.id,CASE s.kind WHEN 'speech' THEN 'speech' ELSE 'member' END AS kind,s.body AS text,s.created_at
    FROM sammy_member_statements s WHERE s.profile_id=$1 AND (NOT s.project OR $2)
`;
export function historyGuidance(found: boolean) {
  return found
    ? "These are the member’s past words. Answer from the evidence alone. State explicitly when a requested conclusion is unsupported. Liking something never establishes a favorite. Do not suggest saving anything or update memory from a lookup."
    : "No match. Try different words or specific examples of that category in alternatives.";
}
type Permissions = Conversation & { allow_workspace?: boolean; memory_enabled?: boolean };

export async function searchRecall(
  client: PoolClient,
  profileId: string,
  turn: Permissions,
  command: Record<string, unknown>,
) {
  if (!familySafeText(command.query, 256)) return [];
  if (command.scope === "memories") {
    if (!turn.memory_enabled) return [];
    return (
      await client.query<RecallEntry>(
        rankedFacts +
          `
      SELECT id,'memory' AS kind,topic AS title,text FROM ranked WHERE score>0
        ORDER BY score DESC,updated_at DESC,id LIMIT 8`,
        [profileId, command.query],
      )
    ).rows;
  }
  if (command.scope === "history") {
    const alternatives = familySafeText(command.alternatives, 512) ? command.alternatives : "";
    // Weight each distinct word once, as for saved facts. Give the member's
    // subject priority, but let a rare name in alternatives beat a generic
    // word in hundreds of unrelated conversations.
    return (
      await client.query<RecallEntry>(
        `
      WITH statements AS (${memberStatements}), words AS (
       SELECT tsvector_to_array(to_tsvector('english',$3)) AS requested,
              tsvector_to_array(to_tsvector('english',$3||' '||$4)) AS terms
      ), matched AS (
       SELECT id,kind,created_at,left(text,600) AS excerpt,
          CASE WHEN term=ANY(requested) THEN 2 ELSE 1 END AS weight,
          count(*) OVER (PARTITION BY term) AS frequency
       FROM statements CROSS JOIN words, unnest(tsvector_to_array(to_tsvector('english',text))) term
       WHERE term=ANY(terms)
      ) SELECT id,kind,${statementDate} AS title,excerpt AS text
       FROM matched GROUP BY id,kind,created_at,excerpt
       ORDER BY sum(weight/sqrt(frequency::float8)) DESC,created_at DESC,id LIMIT 8`,
        [profileId, !!turn.allow_workspace, command.query, alternatives],
      )
    ).rows;
  }
  if (command.scope === "games") {
    if (!turn.allow_workspace) return [];
    // Search every approved release so an older title or a removed character
    // still resolves to the original project. Return each project only once.
    const { rows } = await client.query<RecallEntry>(
      `WITH releases AS (
         SELECT c.id,'game' AS kind,coalesce(c.family_display_title,'Game') AS title,
           concat_ws(' ',f.family_display_name,t.family_display_answer) AS text,t.created_at,
           concat_ws(' ',t.project_brief,request.family_display_question) AS brief,
           websearch_to_tsquery('english',$3) AS terms
         FROM conversations c JOIN turns t ON t.conversation_id=c.id AND t.profile_id=c.profile_id
         JOIN chat_files f ON f.turn_id=t.id AND f.profile_id=t.profile_id
         LEFT JOIN turns request ON request.id=t.origin_turn_id AND request.profile_id=c.profile_id
           AND request.context_revision=t.context_revision AND NOT request.private_google
         WHERE c.profile_id=$1 AND NOT c.archived AND NOT c.private_google_title AND NOT t.private_google
           AND t.context_revision=$2 AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND (t.origin_turn_id IS NOT NULL OR t.version_copy)
           AND f.output AND f.family_preview_approved AND f.name ~* '[.]gbc?$'
       ), hits AS (
         SELECT DISTINCT ON (id) id,kind,title,text,created_at,ts_rank(doc,terms) AS rank
         FROM releases,LATERAL to_tsvector('english',title||' '||text||' '||brief) AS doc
         WHERE doc @@ terms ORDER BY id,rank DESC,created_at DESC
       ) SELECT id,kind,left(title,180) AS title,left(text,480) AS text FROM hits
       ORDER BY rank DESC,created_at DESC,id LIMIT 8`,
      [profileId, turn.context_revision, command.query],
    );
    return rows;
  }
  const kind = command.scope === "conversation" ? "reply" : command.scope === "saved" ? "saved" : null;
  const { rows } = await client.query<RecallEntry>(
    `WITH candidates AS (${approvedReplies} UNION ALL ${savedNotes}),
       search_terms AS (SELECT websearch_to_tsquery('english',$4) AS terms)
     SELECT id,kind,substr(title,1,180) AS title,substr(text,1,320) AS text
     FROM candidates,search_terms,
       LATERAL to_tsvector('english',title||' '||text) AS document(value)
     WHERE ($5::text IS NULL OR kind=$5) AND document.value @@ terms
     ORDER BY ts_rank(document.value,terms) DESC,created_at DESC,id LIMIT 6`,
    [profileId, turn.conversation_id, turn.context_revision, command.query, kind],
  );
  return rows;
}

export async function readRecall(
  client: PoolClient,
  profileId: string,
  turn: Permissions,
  command: Record<string, unknown>,
) {
  if (typeof command.id !== "string" || !uuid.test(command.id)) return;
  if (command.record === "member" || command.record === "speech") {
    return (
      await client.query<RecallEntry>(
        `
      SELECT id,kind,${statementDate} AS title,text FROM (${memberStatements}) statements
      WHERE id=$3 AND kind=$4`,
        [profileId, !!turn.allow_workspace, command.id, command.record],
      )
    ).rows[0];
  }
  if (command.record === "memory" && turn.memory_enabled) {
    const fact = (
      await client.query<RecallEntry & { version: number }>(
        `
      SELECT id,'memory' AS kind,source AS title,text,version FROM sammy_recall_memories
      WHERE profile_id=$1 AND id=$2`,
        [profileId, command.id],
      )
    ).rows[0];
    if (!fact) return;
    const origins = await memoryOrigins(client, profileId, fact.id, fact.version, "reply");
    return {
      ...fact,
      origins: origins.map(({ kind, time, text }) => ({ kind, time, text: text.slice(0, 600) })),
    };
  }
  if (command.record === "reply") {
    const { rows } = await client.query<RecallEntry>(
      `SELECT id,kind,substr(title,1,180) AS title,substr(text,1,$5) AS text
       FROM (${approvedReplies} AND t.id=$4) AS reply`,
      [profileId, turn.conversation_id, turn.context_revision, command.id, familyAnswerLimit],
    );
    return rows[0];
  }
  if (command.record === "saved") {
    const { rows } = await client.query<RecallEntry>(
      `SELECT id,kind,substr(title,1,180) AS title,substr(text,1,6000) AS text
       FROM (${savedNotes} AND n.id=$2) AS saved`,
      [profileId, command.id],
    );
    return rows[0];
  }
}
