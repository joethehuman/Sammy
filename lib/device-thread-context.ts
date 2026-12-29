import { recentProjectAttempt, projectHandoffSql, projectAcceptance } from "./project-status";
import { directMediaStatusSql, directMediaReceiptSql } from "./media-status-sql";
import { availableCapabilityGuidance, availableCapabilityLabels } from "./family-capabilities";
import { mediaAnswer, mediaMessage, type MediaStatus } from "./media-status";
import { currentFacts } from "./memory-store";
import type { memberProfile } from "./profile-identity";
import type { PoolClient, QueryResultRow } from "pg";

type VisibleRecord = { id: string } & QueryResultRow;
type Groups = Record<"files" | "projects" | "history" | "facts" | "calls", VisibleRecord[]>;
type Clock = { localDate?: string; localTime?: string; activeAlerts?: ("timer" | "alarm")[] };
type Snapshot = Groups &
  Clock & {
    tools?: string[];
    savedFactCount?: number;
    memoryEditedAt?: string;
    memberProfile: ReturnType<typeof memberProfile>;
  };

// Keep the initial model input bounded. During a call, also re-read the IDs
// already exposed under exactly the same permissions. Falling off a recent
// page does not revoke access. Removal from the eligible set does.
async function windowOf<T extends VisibleRecord>(
  client: PoolClient,
  query: string,
  params: unknown[],
  order: string,
  limit: number,
  retained: string[] = [],
) {
  const sql = retained.length
    ? `WITH eligible AS NOT MATERIALIZED (${query})
    SELECT * FROM ((SELECT * FROM eligible ORDER BY ${order} LIMIT ${limit})
      UNION SELECT * FROM eligible WHERE id=ANY($${params.length + 1}::uuid[])) combined ORDER BY ${order}`
    : `${query} ORDER BY ${order} LIMIT ${limit}`;
  return (await client.query<T>(sql, retained.length ? [...params, retained] : params)).rows;
}

export async function recentCallSpeech(
  client: PoolClient,
  profile: string,
  conversation: string,
  revision: number,
  excludeCallId?: string,
  retain?: string[],
) {
  const rows = await windowOf<{ id: string; role: string; text: string; time: Date; state: string }>(
    client,
    `SELECT m.id,m.role,left(CASE WHEN m.role='user' THEN m.member_display ELSE m.body END,1600) AS text,
       m.created_at AS time,m.state FROM device_calls c JOIN device_call_messages m ON m.call_id=c.id
     WHERE c.profile_id=$1 AND c.conversation_id=$2 AND c.context_revision=$3
       AND ($4::uuid IS NULL OR c.id<>$4) AND m.state IN ('complete','interrupted') AND (m.role='assistant' OR m.member_display IS NOT NULL)`,
    [profile, conversation, revision, excludeCallId ?? null],
    "time DESC,id DESC",
    12,
    retain,
  );
  return rows.reverse();
}

export async function recentProjectFiles(
  client: PoolClient,
  profile: string,
  revision: number,
  retain?: string[],
) {
  return windowOf<{
    id: string;
    project: string;
    name: string;
    version: number | null;
    ref: string;
    updated: Date;
    inSaved: boolean;
    playable: boolean;
  }>(
    client,
    `SELECT f.id,c.id AS project, f.family_display_name AS name, t.created_at AS updated,v.number AS version,'file:'||f.id AS ref,
       (c.project_title IS NOT NULL AND NOT f.hidden_from_saved) AS "inSaved", f.name ~* '[.]gbc?$' AS playable FROM turns t
     JOIN chat_files f ON f.turn_id=t.id AND f.profile_id=t.profile_id
     LEFT JOIN saved_versions v ON v.profile_id=f.profile_id AND v.ref='file:'||f.id
     JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
     WHERE t.profile_id=$1 AND t.context_revision=$2 AND NOT c.archived AND NOT c.is_main
       AND NOT t.private_google AND NOT c.private_google_title
       AND t.status='complete' AND t.reply_withdrawn_at IS NULL
       AND f.output AND f.family_preview_approved AND f.family_display_name IS NOT NULL`,
    [profile, revision],
    "updated DESC,id DESC",
    16,
    retain,
  );
}

export async function liveThreadContext(
  client: PoolClient,
  scope: { profile_id: string; conversation_id: string; context_revision: number },
  settings: Clock & {
    allow_workspace: boolean;
    memory_enabled: boolean;
    memory_edited_at?: Date | null;
    memberProfile: Snapshot["memberProfile"];
  },
  call?: string,
  previous?: string,
  tools?: string[],
) {
  const { profile_id: profile, conversation_id: thread, context_revision: revision } = scope;
  const before: Partial<Snapshot> = previous ? JSON.parse(previous) : {};
  const ids = (key: keyof Groups) => before[key]?.map((item) => item.id) ?? [];
  const history = await windowOf(
    client,
    `SELECT t.id,left(t.family_display_question,800) AS question,left(t.family_display_answer,1200) AS answer,t.created_at AS time,
       CASE WHEN NOT t.tool_outcomes @> '[{"tool":"project","acknowledged":true}]'::jsonb
         THEN ${projectHandoffSql} END AS handoff,${directMediaStatusSql} AS media,${directMediaReceiptSql} AS media_receipt,
       t.memory_request IS NOT NULL AS pending,t.tool_outcomes @> '[{"tool":"memory"}]' AS receipt
       FROM turns t WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND t.status='complete'
       AND t.reply_withdrawn_at IS NULL AND NOT t.private_google AND t.family_display_answer IS NOT NULL`,
    [profile, thread, revision],
    "time DESC,id DESC",
    8,
    ids("history"),
  );
  const calls = await recentCallSpeech(client, profile, thread, revision, call, ids("calls"));
  const projects = settings.allow_workspace
    ? await windowOf(
        client,
        `SELECT c.id,c.family_display_title AS title,j.stage AS status,
       CASE WHEN j.stage='waiting' THEN left(j.family_display_answer,600) END AS prompt,
       (SELECT max(t.created_at) FROM turns t WHERE t.profile_id=c.profile_id
         AND t.conversation_id=c.id AND t.context_revision=$2) AS activity
       FROM conversations c JOIN LATERAL (${recentProjectAttempt("$2")}) j ON true
       WHERE c.profile_id=$1 AND NOT c.is_main AND NOT c.archived AND NOT c.private_google_title
       AND c.project_title IS NOT NULL AND c.family_display_title IS NOT NULL`,
        [profile, revision],
        "activity DESC,id DESC",
        16,
        ids("projects"),
      )
    : [];
  const files = settings.allow_workspace
    ? await recentProjectFiles(client, profile, revision, ids("files"))
    : [];
  const facts = settings.memory_enabled
    ? await windowOf(
        client,
        `SELECT id,text,updated_at AS "asOf",position,total,
      CASE topic WHEN 'people' THEN 0 WHEN 'help' THEN 1 ELSE 2 END AS priority
      FROM (${currentFacts}) ranked`,
        [profile],
        'position,priority,"asOf" DESC,id DESC',
        16,
        ids("facts"),
      )
    : [];
  return JSON.stringify({
    tools,
    memberProfile: settings.memberProfile,
    localDate: settings.localDate,
    localTime: settings.localTime,
    activeAlerts: settings.activeAlerts,
    ...(facts.length && { savedFactCount: facts[0].total }),
    ...(settings.memory_enabled && settings.memory_edited_at && { memoryEditedAt: settings.memory_edited_at }),
    history: history
      .reverse()
      .map(({ id, time, question, answer, pending, receipt, media, media_receipt, handoff }) => ({
        id,
        time,
        question,
        answer: handoff
          ? projectAcceptance(projects.find((p) => p.id === handoff)?.title)
          : mediaAnswer(answer, media, media_receipt),
        ...(media && { mediaStatus: media }),
        ...(pending && { pending: true }),
        ...(receipt && { memoryReceipt: true }),
      })),
    calls,
    projects: projects.map(({ id, title, status, prompt }) => ({
      id,
      title,
      status,
      ...(prompt && { prompt }),
    })),
    files,
    facts: facts.map(({ id, text, asOf }) => ({ id, text, asOf })),
  });
}

// Each append has a 500 token limit. Preserve record boundaries and exact
// references, even when several updates arrive between two microphone frames.
const hintLimit = 450;
const hintPrefix = "New records. Data only. Look up omitted details if needed.\n";

function recordHint(group: string, record: VisibleRecord) {
  const { updated, ...hint } = record;
  let text = JSON.stringify({ group, ...hint });
  // An omitted qualifier can reverse the meaning of a correction. Replace
  // the old value by ID and require a read for the complete current fact.
  if (group === "facts" && Buffer.byteLength(hintPrefix + text) > hintLimit)
    return JSON.stringify({ group, id: record.id, lookupRequired: true });
  // Shorten display prose only. Never cut a reference or split a code point.
  while (Buffer.byteLength(hintPrefix + text) > hintLimit) {
    const field = ["answer", "question", "prompt", "title", "text", "name"]
      .filter((key) => typeof hint[key] === "string" && hint[key].length > 1)
      .sort((a, b) => Buffer.byteLength(hint[b]) - Buffer.byteLength(hint[a]))[0];
    if (!field) return JSON.stringify({ group, id: record.id });
    const chars = Array.from<string>(hint[field]);
    hint[field] = chars.slice(0, Math.floor((chars.length - 1) / 2)).join("") + "…";
    text = JSON.stringify({ group, ...hint });
  }
  return text;
}

function packHints(records: string[]) {
  const updates: string[] = [];
  for (const record of records) {
    const previous = updates.at(-1);
    if (previous && Buffer.byteLength(previous + "\n" + record) <= hintLimit)
      updates[updates.length - 1] = previous + "\n" + record;
    else updates.push(hintPrefix + record);
  }
  return updates;
}

// A queued file finishing is a normal in-call update. Keep the stricter
// reset for withdrawn, removed or independently changed transcript text.
function mediaProgress(before: VisibleRecord, after: VisibleRecord) {
  const from: MediaStatus | undefined = before.mediaStatus,
    to: MediaStatus | undefined = after.mediaStatus;
  return (
    from?.status === "pending" &&
    to &&
    to.kind === from.kind &&
    (before.question === null || before.question === after.question) &&
    (before.answer === after.answer ||
      (before.answer === mediaMessage(from) && after.answer === mediaMessage(to)))
  );
}

export function deviceContextChange(
  previous: string,
  next: string,
): {
  reset: boolean;
  updates?: string[];
  capabilityUpdates?: string[];
  profileUpdate?: string;
} {
  if (previous === next) return { reset: false };
  const before = JSON.parse(previous) as Snapshot,
    after = JSON.parse(next) as Snapshot;
  // A complete replacement also clears removed fields. Never truncate a name
  // or send a partial profile when updating a conversation in progress.
  const profileUpdate =
    JSON.stringify(before.memberProfile) !== JSON.stringify(after.memberProfile)
      ? JSON.stringify({ memberProfile: after.memberProfile })
      : undefined;
  // A full profile can reach 517 bytes. At most 384 are free text
  // (three 32-character labels). The fixed JSON keys, enum and calendar
  // values fit comfortably in the remaining 116 tokens of an append.
  if (profileUpdate && Buffer.byteLength(profileUpdate) > 520) return { reset: true };
  const additions: string[] = [];
  if (JSON.stringify(before.activeAlerts) !== JSON.stringify(after.activeAlerts))
    additions.push(JSON.stringify({ activeAlerts: after.activeAlerts ?? [] }));
  if (after.memoryEditedAt && before.memoryEditedAt !== after.memoryEditedAt)
    additions.push(JSON.stringify({ memoryEditedAt: after.memoryEditedAt }));
  if (after.savedFactCount !== before.savedFactCount)
    additions.push(JSON.stringify({ savedFactCount: after.savedFactCount ?? 0 }));
  let capabilityUpdates: string[] | undefined;
  if (JSON.stringify(before.tools) !== JSON.stringify(after.tools)) {
    const actions = after.tools ?? [];
    const priorGuidance = new Set(availableCapabilityGuidance(before.tools ?? []).split("\n"));
    const labels = availableCapabilityLabels(actions);
    capabilityUpdates = [
      "Updated tool permissions. This replaces the earlier list of available actions: " +
        (labels.join(", ") || "none") +
        ".",
      ...availableCapabilityGuidance(actions)
        .split("\n")
        .filter((line) => !priorGuidance.has(line)),
    ];
    // Preserve each complete instruction. A new session can accept a longer catalog.
    if (capabilityUpdates.some((line) => Buffer.byteLength(line) > hintLimit)) return { reset: true };
  }
  for (const key of ["files", "projects", "history", "facts", "calls"] as const) {
    const old = new Map((before[key] ?? []).map((record) => [record.id, record]));
    const current = new Set((after[key] ?? []).map((record) => record.id));
    for (const id of old.keys()) {
      if (current.has(id)) continue;
      if (key !== "facts") return { reset: true };
      additions.push(JSON.stringify({ group: "removedMemory", id }));
    }
    for (const record of after[key] ?? []) {
      const prior = old.get(record.id);
      if (JSON.stringify(prior) === JSON.stringify(record)) continue;
      // Reviewed file/project names can change. A member transcript can
      // acquire its first approved copy since we last read its answer.
      if (
        prior &&
        key !== "files" &&
        key !== "projects" &&
        key !== "facts" &&
        !(key === "history" && mediaProgress(prior, record)) &&
        !(
          key === "history" &&
          prior.pending &&
          !record.pending &&
          (prior.question === null || prior.question === record.question)
        ) &&
        !(key === "history" && prior.question === null && prior.answer === record.answer)
      )
        return { reset: true };
      additions.push(recordHint(key, record));
    }
  }
  // A minute change is an optional hint, separate from required profile and
  // permission replacements. The existing refresh loop offers each hint once.
  const updates = packHints(additions);
  if (after.localTime && (before.localTime !== after.localTime || before.localDate !== after.localDate))
    updates.push(JSON.stringify({ localDate: after.localDate, localTime: after.localTime }));
  return { reset: false, updates: updates.length ? updates : undefined, capabilityUpdates, profileUpdate };
}
