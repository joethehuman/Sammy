import type { PoolClient } from "pg";
import { scopedDb } from "./db-scope";
import type { MemoryFact, MemoryRef, MemoryTopic } from "./memory-topics";
import { memoryTopics, memorySources } from "./memory-topics";
import { uuid } from "./household";

// A repeated assertion refreshes recency without rewriting a member edit
// or bumping its version. Keep one deliberate choice and one recent fact near
// the front of each topic even when a profile has many explicit saves.
export const currentFacts = `
 SELECT id,text,topic,source,version,search_document,greatest(updated_at,confirmed_at) AS updated_at,
   count(*) OVER ()::int AS total,
   row_number() OVER (PARTITION BY topic ORDER BY
     (source<>'automatic' AND preferred=1) DESC,greatest(updated_at,confirmed_at) DESC,id) AS position
 FROM (SELECT id,text,topic,source,version,search_document,updated_at,confirmed_at,
     row_number() OVER (PARTITION BY topic ORDER BY
     (source<>'automatic') DESC,greatest(updated_at,confirmed_at) DESC,id) AS preferred
   FROM sammy_recall_memories WHERE profile_id=$1) visible`;

// Score distinct matches within this member's records only. An unusual word
// should outweigh a generic term repeated in many facts and their synonyms.
export const rankedFacts = `
 WITH eligible AS (${currentFacts}), words AS (
   SELECT tsvector_to_array(to_tsvector('english',left($2,6000))) AS terms
 ), matched AS (
   SELECT id,count(*) OVER (PARTITION BY term) AS frequency
   FROM eligible CROSS JOIN words, unnest(tsvector_to_array(search_document)) term
   WHERE term=ANY(words.terms)
 ), scored AS (
   SELECT id,sum(1/sqrt(frequency::float8)) AS score FROM matched GROUP BY id
 ), ranked AS (
   SELECT eligible.*,coalesce(score,0) AS score FROM eligible LEFT JOIN scored USING(id)
 )`;

// Spend a few reserved slots on enduring details, leave room for a match
// from any topic and allow the model to look up more only when useful.
export async function memoryContext(client: PoolClient, profile: string, question: string) {
  const result = await client.query<{ id: string; text: string; asOf?: Date; total: number }>(
    rankedFacts +
      `
   SELECT id,text,updated_at AS "asOf",total FROM ranked
   WHERE score>0 OR position<=CASE topic WHEN 'people' THEN 6 WHEN 'help' THEN 3 ELSE 2 END
   ORDER BY (position<=2) DESC,score DESC,position,updated_at DESC,id LIMIT 18`,
    [profile, question],
  );
  return result.rows;
}

export async function relatedMemories(client: PoolClient, profile: string, text: string, target?: string) {
  const result = await client.query<MemoryFact>(
    rankedFacts +
      `
    SELECT id,text,topic,source,version FROM ranked
    ORDER BY (id=$3::uuid) DESC,score DESC,position,updated_at DESC,id LIMIT 60`,
    [profile, text, target ?? null],
  );
  return result.rows;
}

export type VisibleMemory = MemoryFact & {
  updated_at: Date;
  private_google: boolean;
  has_evidence: boolean;
  profile_revision: number;
  rules_revision: number;
  paused: boolean;
  paused_count?: number;
};
export type MemoryPage = { items: VisibleMemory[]; more: boolean };
// A member can inspect and remove paused facts even with memory turned off.
// Expose the current revision for a single, versioned decision in Settings.
const settingsRows = `
  SELECT m.*,p.identity_revision AS profile_revision,p.rules_revision,
    NOT m.private_google AND NOT m.profile_independent AND m.identity_revision<>p.identity_revision AS paused
  FROM family_memories m JOIN profiles p ON p.id=m.profile_id WHERE m.profile_id=$1`;
const columns =
  "id,text,source,topic,updated_at,version,private_google,profile_revision,rules_revision,paused,jsonb_array_length(evidence)>0 AS has_evidence";
export async function memoryOverview(profile: string, actor: string) {
  const result = await scopedDb(profile, actor).query<VisibleMemory>(
    `
    SELECT ${columns},paused_count FROM (
      SELECT *, count(*) FILTER (WHERE paused) OVER ()::int AS paused_count,
        row_number() OVER (PARTITION BY topic ORDER BY updated_at DESC,id) AS position
      FROM (${settingsRows}) facts WHERE NOT private_google
    ) ranked WHERE position<=2 ORDER BY updated_at DESC,id`,
    [profile],
  );
  return result.rows;
}

export async function memoryPage(
  profile: string,
  actor: string,
  query: string,
  topic: string,
  source: string,
  page: number,
  pausedOnly = false,
): Promise<MemoryPage> {
  if (
    !uuid.test(profile) ||
    typeof query !== "string" ||
    query.length > 160 ||
    (topic !== "" && !Object.hasOwn(memoryTopics, topic)) ||
    (source !== "" && !Object.hasOwn(memorySources, source)) ||
    !Number.isSafeInteger(page) ||
    page < 0 ||
    page > 100000
  )
    throw new Error("Invalid memory search.");
  const { rows } = await scopedDb(profile, actor).query<VisibleMemory>(
    `
    SELECT ${columns} FROM (${settingsRows}) facts WHERE (NOT $6::boolean OR paused)
      AND ($2='' OR strpos(lower(text||' '||terms),lower($2))>0 OR search_document @@ plainto_tsquery('english',$2))
      AND ($3='' OR topic=$3) AND ($4='' OR source=$4)
    ORDER BY updated_at DESC,id LIMIT 13 OFFSET $5`,
    [profile, query.trim(), topic, source, page * 12, pausedOnly],
  );
  return { items: rows.slice(0, 12), more: rows.length > 12 };
}

export type Origin = { kind: MemoryRef["kind"]; text: string; time: Date; voice_note: boolean };
// Only the original approved member's words. Never duplicate the transcript
// in a memory row or return stale, hidden or private material by reference.
export async function memoryOrigins(
  db: Pick<ReturnType<typeof scopedDb>, "query">,
  profile: string,
  id: string,
  version: number,
  purpose: "reply" | "settings" = "settings",
) {
  const { rows } = await db.query<Origin>(
    `
   WITH refs AS (
    SELECT ref.kind,ref.id FROM family_memories m,
      LATERAL jsonb_to_recordset(m.evidence) AS ref(kind text,id uuid)
    WHERE m.profile_id=$1 AND m.id=$2 AND m.version=$3 AND NOT m.private_google
   )
   SELECT s.kind,s.body AS text,s.created_at AS time,s.voice_note
     FROM refs r JOIN sammy_member_statements s ON s.kind=r.kind AND s.id=r.id
     JOIN profiles p ON p.id=s.profile_id
     WHERE s.profile_id=$1 AND (NOT s.project OR p.allow_workspace)
       AND ($4 OR s.created_at>p.identity_changed_at)
   ORDER BY time`,
    [profile, id, version, purpose === "settings"],
  );
  return rows;
}

export type MemoryEdit = { identityRevision: number } & (
  | { text: string; topic: MemoryTopic }
  | { resume: true; rulesRevision: number }
);

// The caller has locked the authorized profile. Both the text and the profile
// must still match the member's choice. Removal is possible even while off.
export async function manageMemory(
  client: PoolClient,
  profile: string,
  id: string,
  version: number,
  edit?: MemoryEdit,
) {
  if (!edit)
    return !!(
      await client.query("DELETE FROM family_memories WHERE profile_id=$1 AND id=$2 AND version=$3", [
        profile,
        id,
        version,
      ])
    ).rowCount;
  if ("resume" in edit)
    return !!(
      await client.query(
        // Consent covers the displayed text, not old hidden search terms.
        // A later off/on switch also requires a fresh choice in Settings.
        `UPDATE family_memories m SET identity_revision=p.identity_revision,terms='',
          updated_at=clock_timestamp(),version=m.version+1
         FROM profiles p WHERE p.id=$1 AND p.memory_enabled AND p.identity_revision=$4 AND p.rules_revision=$5
           AND m.profile_id=p.id AND m.id=$2 AND m.version=$3 AND NOT m.private_google
           AND NOT m.profile_independent AND m.identity_revision<>p.identity_revision
           AND public.sammy_owner() IS NOT NULL`,
        [profile, id, version, edit.identityRevision, edit.rulesRevision],
      )
    ).rowCount;
  const conflict = await client.query(
    "SELECT id,topic,version FROM family_memories WHERE profile_id=$1 AND text=$2",
    [profile, edit.text],
  );
  const same = conflict.rows[0];
  if (same && same.id !== id) return false;
  if (same?.topic === edit.topic) return same.version === version;
  return !!(
    await client.query(
      // Edited text no longer has independent review. Editing a paused fact
      // leaves it paused until the member explicitly chooses to use it.
      `UPDATE family_memories m SET text=$4,topic=$5,terms='',evidence='[]',
        legacy_key=NULL,source='edited',updated_at=clock_timestamp(),version=m.version+1,
        identity_revision=CASE WHEN m.profile_independent THEN p.identity_revision ELSE m.identity_revision END,
        profile_independent=false
       FROM profiles p WHERE p.id=$1 AND p.memory_enabled AND p.identity_revision=$6
         AND m.profile_id=p.id AND m.id=$2 AND m.version=$3`,
      [profile, id, version, edit.text, edit.topic, edit.identityRevision],
    )
  ).rowCount;
}
