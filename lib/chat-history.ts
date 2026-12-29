import { browserMessages } from "./browser-messages";
import {
  projectAcceptance,
  projectLabels,
  recentProjectAttempt,
  projectStageSql,
  textHandoffSql,
  workspaceDeadlineMessage,
  type ProjectStatus,
} from "./project-status";
import { mediaProgressSql } from "./media-status-sql";
import { mediaAnswer, type MediaStatus } from "./media-status";
import { googleContinuationId } from "./google-workspace";
import { profileViewVersion } from "./profile-view-version";
import {
  hiddenMemberMessage,
  transcriptDisplays,
  type DeferReview,
  type DisplayField,
} from "./family-transcript-display";
import { projectReceipt } from "./project-mention";
import { fallbackTitle } from "./chat-title";
import type { PoolClient } from "pg";
import type { scopedDb } from "./db-scope";
import { forecastDisplayLabel, recordedForecast } from "./weather-source";
import { callLines, reviewedLine, speechReview, type Call, type SpeechLine } from "./call-history";
import type { SavedArtwork } from "./saved-artwork";
import { projectInteractionSql, type ProjectInteraction } from "./project-interaction";
import { isProjectActivity, projectActivityLabels } from "./project-activity";

type ChatDb = ReturnType<typeof scopedDb>;
export { workspaceDeadlineMessage } from "./project-status";
export type ThreadSummary = {
  id: string;
  title: string | null;
  pinned: boolean;
  activity: string;
  unread: boolean;
  reviewPending?: boolean;
};
export type ThreadCursor = Pick<ThreadSummary, "id" | "activity" | "pinned">;
export type Turn = {
  id: string;
  question: string;
  messages?: string[];
  answer: string | null;
  replyTime: string | null;
  sentTime?: string;
  status: string;
  speaker_name: string | null;
  device: boolean;
  voiceNote?: boolean;
  withdrawn?: boolean;
  reviewId?: string;
  call?: Call;
  callOutput?: boolean;
  workspace_turn: boolean;
  project_update: boolean;
  delegated?: boolean;
  canSteer?: boolean;
  discussion?: boolean;
  needsFileSelection?: boolean;
  browserReply?: boolean;
  duplicateInstruction?: boolean;
  instructionOnly?: boolean;
  questionPending?: boolean;
  reviewPending?: boolean;
  questionBlocked?: boolean;
  progress?: string | null;
  project: {
    id: string;
    attempt?: string;
    title: string;
    status: string;
    stage?: ProjectStatus["stage"];
    label?: string;
    originalTitle?: string;
  } | null;
  files: {
    id: string;
    name: string;
    output: boolean;
    preview?: boolean;
    format?: string;
    projectTitle?: string;
    favorite?: boolean | null;
  }[];
  notes?: { id: string; title: string; favorite: boolean }[];
  media: (SavedArtwork & MediaStatus & { favorite: boolean; source_url: string | null })[];
  location_requested: boolean;
  forecast?: { label: string; url: string; provider: string };
};

type TitleRow = {
  id: string;
  title: string | null;
  managed: boolean;
  display: string | null;
  opening: string | null;
};

function titleField(row: TitleRow): DisplayField[] {
  return row.managed && row.title
    ? [{ kind: "title", id: row.id, value: row.title, display: row.display }]
    : [];
}

const threadPageSize = 25;
const turnActivity = (alias: string) =>
  `greatest(${alias}.created_at,${alias}.answered_at,${alias}.project_failed_at)`;

async function readThreadRows(
  db: ChatDb,
  profile: string,
  before?: ThreadCursor,
  archived = false,
  ids?: string[],
) {
  const { rows } = await db.query<ThreadSummary & TitleRow>(
    `WITH recent AS (
       SELECT c.id, c.profile_id, c.project_title, c.chat_title, c.family_display_title, c.pinned,
         coalesce(latest.activity_at,c.created_at) AS activity_at,
         coalesce(latest.activity_at>c.sidebar_read_at,false) AS unread
       FROM conversations c
       LEFT JOIN LATERAL (
         SELECT greatest(
           (SELECT max(${turnActivity("t")}) FROM turns t WHERE t.profile_id=c.profile_id AND t.conversation_id=c.id),
           (SELECT max(${turnActivity("t")}) FROM turns job JOIN turns t ON t.steers_turn_id=job.id AND t.profile_id=job.profile_id
             WHERE job.profile_id=c.profile_id AND job.conversation_id=c.id AND t.conversation_id<>c.id)
         ) AS activity_at
       ) latest ON true
       WHERE c.profile_id=$1 AND NOT c.is_main AND c.archived=$5 AND ($7::uuid[] IS NULL OR c.id=ANY($7))
         AND (c.archived OR c.pinned OR c.project_title IS NOT NULL OR c.chat_title IS NOT NULL OR latest.activity_at IS NOT NULL)
     ), page AS (
       SELECT * FROM recent
       WHERE $2::timestamptz IS NULL OR (pinned, activity_at, id) < ($6::boolean, $2::timestamptz, $3::uuid)
       ORDER BY pinned DESC, activity_at DESC, id DESC LIMIT $4
     )
     SELECT page.id, page.pinned, page.unread, coalesce(page.project_title,page.chat_title) AS title, page.family_display_title AS display,
       (SELECT conversation_mode FROM profiles WHERE id=$1)='managed' AS managed, first_turn.question AS opening,
       to_char(page.activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity
     FROM page
     LEFT JOIN LATERAL (
       SELECT question FROM turns WHERE profile_id=page.profile_id AND conversation_id=page.id
       ORDER BY created_at, id LIMIT 1
     ) first_turn ON true
     ORDER BY page.pinned DESC, page.activity_at DESC, page.id DESC`,
    [
      profile,
      before?.activity ?? null,
      before?.id ?? null,
      threadPageSize + 1,
      archived,
      before?.pinned ?? false,
      ids ?? null,
    ],
  );
  return rows;
}

export async function readHistoryVersions(db: ChatDb, profile: string, conversation?: string) {
  // Activity can change without a sidebar revision (cancellation or a
  // deadline). Use the two active-turn partial indexes, not a history scan.
  const { rows } = await db.query<{
    sidebar: string;
    transcript: string | null;
    profileVersion: string;
    quiet: boolean;
    saved: string;
    working: string[];
  }>(
    `SELECT ${profileViewVersion} AS "profileVersion", public.sammy_quiet_now(p.id) AS quiet, coalesce(saved.revision,0)::text AS saved, coalesce(sidebar.revision,0)::text AS sidebar,
       ARRAY(
         SELECT DISTINCT CASE WHEN thread.is_main THEN 'main' ELSE thread.id::text END
         FROM (
           SELECT conversation_id FROM turns WHERE profile_id=p.id AND origin_turn_id IS NULL
             AND status IN ('pending','running') AND deadline>now()
           UNION ALL
           SELECT conversation_id FROM turns WHERE profile_id=p.id AND origin_turn_id IS NOT NULL
             AND status IN ('pending','running') AND deadline>now()
         ) job
         JOIN conversations thread ON thread.profile_id=p.id AND thread.id=job.conversation_id
         WHERE NOT thread.archived ORDER BY 1
       ) AS working,
       CASE WHEN c.id IS NOT NULL THEN coalesce(transcript.revision,0)::text END AS transcript
     FROM profiles p
     LEFT JOIN history_revisions saved ON saved.profile_id=p.id AND saved.scope_key='saved'
     LEFT JOIN history_revisions sidebar ON sidebar.profile_id=p.id AND sidebar.scope_key='sidebar'
     LEFT JOIN conversations c ON c.profile_id=p.id AND c.id=$2
     LEFT JOIN history_revisions transcript ON transcript.profile_id=p.id AND transcript.scope_key=c.id::text
     WHERE p.id=$1`,
    [profile, conversation ?? null],
  );
  return rows[0];
}

export async function readThreads(
  db: ChatDb,
  profile: string,
  before?: ThreadCursor,
  archived = false,
  defer?: DeferReview,
  ids?: string[],
) {
  // Read the revision first so a concurrent write can only cause a redundant refresh.
  const snapshot = before || ids ? undefined : await readHistoryVersions(db, profile);
  const version = before || ids ? "" : (snapshot?.sidebar ?? "0");
  const rows = await readThreadRows(db, profile, before, archived, ids);
  const page = rows.slice(0, threadPageSize);
  const displays = await transcriptDisplays(db, profile, page.flatMap(titleField), defer);
  const items = page.map(({ opening, display, managed, ...row }) => ({
    ...row,
    title: managed
      ? (displays.get("title", row.id) ?? null)
      : (row.title ?? (opening && fallbackTitle(opening))),
    reviewPending: displays.isPending("title", row.id),
  }));
  const last = items.at(-1);
  return {
    ...(displays.pending && { reviewPending: true }),
    version,
    archived,
    items,
    ...(snapshot && !archived && { activity: { working: snapshot.working, quiet: snapshot.quiet } }),
    next:
      rows.length > threadPageSize && last
        ? { id: last.id, activity: last.activity, pinned: last.pinned }
        : null,
  };
}

export async function readThread(db: ChatDb, profile: string, conversation?: string, defer?: DeferReview) {
  const { rows } = await db.query<
    TitleRow & {
      version: string;
      savedVersion: string;
      is_main: boolean;
      archived: boolean;
      project_title: string | null;
      project: ProjectInteraction | null;
      naming: boolean;
    }
  >(
    `SELECT c.id, coalesce((SELECT revision FROM history_revisions WHERE profile_id=c.profile_id AND scope_key=c.id::text),0)::text AS version,
     coalesce((SELECT revision FROM history_revisions WHERE profile_id=c.profile_id AND scope_key='saved'),0)::text AS "savedVersion",
     c.is_main, c.archived, c.project_title, ${projectInteractionSql()} AS project, CASE WHEN c.is_main THEN 'Sammy' ELSE coalesce(c.project_title,c.chat_title) END AS title,
     c.family_display_title AS display, (SELECT conversation_mode FROM profiles WHERE id=$1)='managed' AS managed, first_turn.question AS opening, coalesce(NOT c.is_main AND c.project_title IS NULL AND c.chat_title IS NULL
        AND first_turn.created_at > now()-interval '30 seconds', false) AS naming FROM conversations c
     LEFT JOIN LATERAL (
       SELECT question,created_at FROM turns WHERE profile_id=c.profile_id AND conversation_id=c.id
       ORDER BY created_at, id LIMIT 1
     ) first_turn ON true
     WHERE c.profile_id=$1 AND (CASE WHEN $2::uuid IS NULL THEN c.is_main ELSE c.id=$2 END)`,
    [profile, conversation ?? null],
  );
  if (!rows[0]) return;
  const { opening, managed, display, project_title, ...row } = rows[0];
  const displays = await transcriptDisplays(db, profile, row.is_main ? [] : titleField(rows[0]), defer);
  const title = row.is_main
    ? "Sammy"
    : managed
      ? (displays.get("title", row.id) ?? null)
      : (row.title ?? (opening && fallbackTitle(opening)));
  return { ...row, title, projectThread: Boolean(project_title), naming: row.naming || displays.pending };
}

export async function readCallTranscript(
  db: ChatDb,
  profile: string,
  conversation: string,
  call: string,
  afterMessage?: string,
  defer?: DeferReview,
) {
  const limit = 60;
  const {
    rows: [row],
  } = await db.query<{ messages: SpeechLine[] | null }>(
    `SELECT ${callLines(true)} AS messages FROM (
       SELECT c.id,c.profile_id,c.conversation_id,c.ended_at,c.lease_until<=now() AS expired
       FROM device_calls c WHERE c.profile_id=$1 AND c.conversation_id=$2 AND c.id=$3
     ) p`,
    [
      profile,
      conversation,
      call,
      afterMessage ?? null,
      process.env.SAMMY_SHOW_PENDING_SPOKEN !== "false",
      limit + 1,
    ],
  );
  if (!row?.messages) return;
  const page = row.messages.slice(0, limit);
  const displays = await transcriptDisplays(db, profile, page.flatMap(speechReview), defer);
  return {
    messages: page.map((line) => reviewedLine(line, displays)),
    reviewPending: displays.pending,
    next: row.messages.length > limit ? page.at(-1)!.id : null,
  };
}

export type TranscriptPage = NonNullable<Awaited<ReturnType<typeof readCallTranscript>>>;

export async function readTurns(
  db: ChatDb,
  profile: string,
  conversation: string,
  before?: string,
  defer?: DeferReview,
  ids?: string[],
) {
  const limit = 30;
  type HistoryRow = Omit<Turn, "files" | "project"> & {
    offsets: number[] | null;
    acknowledged: boolean;
    files: (Turn["files"][number] & { display: string | null })[];
    created_at: Date;
    receipt: boolean;
    mediaReceipt: boolean;
    retry: string | null;
    project:
      | (NonNullable<Turn["project"]> & {
          stage: ProjectStatus["stage"];
          start: boolean;
          display: string | null;
          expires: string | null;
        })
      | null;
    expires: Date | null;
    activity: string;
    member_input: DisplayField["memberInput"] | null;
    family_display_answer: string | null;
    managed: boolean;
    family_display_question: string | null;
    handoff: string | null;
    tool_sources: { title: string; url: string }[];
  };
  // Both sources use the same cursor and microsecond ordering, including when
  // the previous page ended on a call. Limit each indexed scan before merging.
  const cursor = `SELECT t.created_at,t.id FROM turns t WHERE t.profile_id=$1 AND t.id=$3 AND (t.conversation_id=$2 OR EXISTS
    (SELECT FROM turns j WHERE j.profile_id=t.profile_id AND j.id=t.steers_turn_id AND j.conversation_id=$2))
    UNION ALL SELECT c.started_at,c.id FROM device_calls c WHERE c.profile_id=$1 AND c.conversation_id=$2 AND c.id=$3`;
  type CallRow = {
    id: string;
    sentTime: string;
    activity: string;
    expires: Date | null;
    busy: Date | null;
    call: Omit<Call, "messages"> & { messages: SpeechLine[] };
  };
  // Apply visibility to the actual project and attachment projections before
  // LIMIT. A run of spoken requests must not consume the page or its lookahead.
  const [regular, calls] = await Promise.all([
    db.query<HistoryRow>(
      `WITH floor AS (
       SELECT c.started_at,c.id FROM device_calls c WHERE c.profile_id=$1 AND c.conversation_id=$2
         AND $5::uuid[] IS NULL AND ($3::uuid IS NULL OR (c.started_at,c.id)<(${cursor}))
       ORDER BY c.started_at DESC,c.id DESC OFFSET ($4-1) LIMIT 1
     ), owned AS MATERIALIZED (
       SELECT turn_id,retry,receipt FROM sammy_call_requests WHERE profile_id=$1 AND conversation_id=$2
         AND turn_id=ANY(coalesce($5::uuid[],ARRAY(
           SELECT t.voice_attempt_id FROM turns t WHERE t.profile_id=$1 AND t.conversation_id=$2
             AND t.voice_attempt_id IS NOT NULL AND NOT t.voice_note AND t.origin_turn_id IS NULL
             AND ($3::uuid IS NULL OR (t.created_at,t.id)<(${cursor}))
             AND (NOT EXISTS (SELECT FROM floor) OR (t.created_at,t.id)>=(SELECT * FROM floor))
         )))
     ), visible AS NOT MATERIALIZED (
       SELECT t.*, speech.turn_id IS NOT NULL AS "callOutput", speech.retry, speech.receipt, ${textHandoffSql} AS text_handoff
       FROM turns t LEFT JOIN owned speech ON speech.turn_id=t.voice_attempt_id
       WHERE t.profile_id=$1 AND (t.conversation_id=$2 OR EXISTS
         (SELECT FROM turns job WHERE job.id=t.steers_turn_id AND job.profile_id=$1 AND job.conversation_id=$2))
         AND ($5::uuid[] IS NULL OR t.id=ANY($5))
         -- Nothing earlier than the 31st call can fit in this window.
         AND (NOT EXISTS (SELECT FROM floor) OR (t.created_at,t.id) >= (SELECT * FROM floor))
         AND ($3::uuid IS NULL OR (t.created_at,t.id)<(${cursor}))
     ), history AS NOT MATERIALIZED (
     SELECT id, created_at, question, answer, voice_note AS "voiceNote", "callOutput", retry, receipt,
       reply_withdrawn_at IS NOT NULL AS withdrawn,
       tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',id)) AS "mediaReceipt",
       (SELECT r.id FROM reply_reviews r WHERE r.id=visible.id AND r.profile_id=$1) AS "reviewId",
       least(CASE WHEN status IN ('pending','running') AND deadline>now() THEN deadline END,
         CASE WHEN location_state='requested' AND location_until>now() THEN location_until END) AS expires,
       coalesce(family_display_question,(SELECT origin.family_display_question FROM turns origin
         WHERE origin.id=visible.origin_turn_id AND origin.profile_id=visible.profile_id
           AND origin.context_revision=visible.context_revision AND origin.question=visible.question
           AND NOT origin.private_google AND origin.reply_withdrawn_at IS NULL)) AS family_display_question,
       family_display_answer, (SELECT conversation_mode FROM profiles WHERE id=$1)='managed' AS managed,
       to_char(${turnActivity("visible")} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentTime",
       to_char(coalesce(answered_at,created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "replyTime",
       CASE WHEN status='running' AND deadline>now() AND reply_withdrawn_at IS NULL
         AND (family_display_question IS NULL OR family_display_question=question)
         AND conversation_id=$2 AND origin_turn_id IS NULL AND voice_attempt_id IS NULL
         AND EXISTS (SELECT FROM browser_turn_jobs b WHERE b.profile_id=$1 AND b.turn_id=visible.id AND b.worker_version<>4)
         THEN true END AS "browserReply",
       project_discussion_for IS NOT NULL AS discussion, browser_message_offsets AS offsets,
       tool_outcomes @> '[{"tool":"project","acknowledged":true}]'::jsonb AS acknowledged,
       CASE WHEN reply_withdrawn_at IS NULL AND tool_outcomes @> '[{"tool":"project_inputs","needsSelection":true}]'::jsonb
         THEN true END AS "needsFileSelection",
       CASE WHEN origin_turn_id IS NOT NULL AND conversation_id=$2 AND workspace_turn
         AND status='running' AND deadline>now() THEN true END AS "canSteer",
       (conversation_id<>$2 OR (origin_turn_id IS NOT NULL AND EXISTS (SELECT FROM turns p WHERE p.id=visible.origin_turn_id AND p.profile_id=$1 AND p.conversation_id<>$2))) AS delegated,
       (version_copy OR EXISTS (SELECT FROM turns p WHERE p.id=visible.origin_turn_id AND p.profile_id=$1 AND p.conversation_id=$2)) AS "duplicateInstruction",
       (text_handoff OR (status='cancelled' AND tool_outcomes @> '[{"tool":"project","stopped":true}]'::jsonb)
         OR ((private_google OR NOT (tool_outcomes @> '[{"tool":"project","acknowledged":true}]'::jsonb))
         AND (conversation_id<>$2 OR EXISTS (SELECT FROM turns child WHERE child.origin_turn_id=visible.id AND child.profile_id=$1 AND child.conversation_id=$2)
          OR EXISTS (SELECT FROM turns j WHERE j.id=visible.steers_turn_id AND j.conversation_id=$2 AND j.profile_id=$1)))) AS "instructionOnly",
       CASE WHEN origin_turn_id IS NULL AND project_result_for IS NULL THEN
         CASE WHEN voice_attempt_id IS NOT NULL THEN 'spoken' ELSE 'typed' END END AS member_input,
       CASE WHEN workspace_turn AND status IN ('pending','running') AND deadline<=now() THEN $6
         WHEN workspace_turn AND status='failed' THEN project_failure
         ELSE coalesce(project_failure,project_phase,(SELECT coalesce(child.project_failure,child.project_phase) FROM turns child WHERE child.origin_turn_id=visible.id AND child.profile_id=$1)) END AS progress,
       speaker_name, tool_sources, workspace_turn,project_result_for IS NOT NULL AS project_update,
       (SELECT json_build_object('id',c.id,'attempt',j.id,'title',c.project_title,'display',c.family_display_title,
          'stage',${projectStageSql},'start',j.workspace_turn AND j.origin_turn_id=visible.id AND visible.project_failed_at IS NULL,
          'expires',CASE WHEN j.status='running' AND j.deadline>now() THEN j.deadline END,'status',
          CASE WHEN j.status='running' AND j.deadline<=now() THEN 'failed' ELSE j.status END)
        FROM turns j JOIN conversations c ON c.id=j.conversation_id AND c.profile_id=j.profile_id
        WHERE (j.origin_turn_id=visible.id OR j.id=visible.project_result_for OR j.id=visible.steers_turn_id) AND j.profile_id=visible.profile_id
          -- A spoken steering instruction belongs in the transcript. Replace
          -- the progress link once the project posts its result here.
          AND (NOT "callOutput" OR (j.origin_turn_id=visible.id AND NOT EXISTS (
            SELECT FROM turns posted WHERE posted.project_result_for=j.id AND posted.profile_id=j.profile_id
              AND posted.conversation_id=visible.conversation_id)))) AS project,
       (SELECT origin.answer FROM turns child JOIN turns origin ON origin.id=child.origin_turn_id AND origin.profile_id=child.profile_id
        WHERE child.id=visible.project_result_for AND child.profile_id=visible.profile_id) AS handoff,
       coalesce((SELECT json_agg(json_build_object('id',f.id,'name',f.name,'output',f.output,'display',f.family_display_name,'preview',f.family_preview_approved,
                   'favorite',CASE WHEN f.output AND NOT f.hidden_from_saved AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND c.project_title IS NOT NULL
                     AND (p.conversation_mode<>'managed' OR f.family_preview_approved) THEN f.favorite END,
                   'projectTitle',CASE WHEN f.output AND c.project_title IS NOT NULL THEN
                     CASE WHEN p.conversation_mode='managed' THEN c.family_display_title ELSE c.project_title END END) ORDER BY f.output,f.position,f.id)
                 FROM chat_files f JOIN turns t ON t.id=f.turn_id AND t.profile_id=f.profile_id
                 JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=f.profile_id
                 JOIN profiles p ON p.id=f.profile_id
                 WHERE (f.turn_id=visible.id OR (f.output AND f.turn_id=visible.project_result_for)) AND f.profile_id=visible.profile_id
                   AND (NOT f.output OR (t.status='complete' AND t.reply_withdrawn_at IS NULL))),'[]') AS files, (voice_attempt_id IS NOT NULL OR EXISTS (SELECT FROM turns origin WHERE origin.id=visible.origin_turn_id AND origin.voice_attempt_id IS NOT NULL)) AS device,
       coalesce((SELECT json_agg(json_build_object('id',i.id,'kind',i.kind,'title',i.title,'status',i.status,'failure',i.media_failure,'progress',${mediaProgressSql},'favorite',i.favorite,'source_url',CASE WHEN i.status='ready' THEN i.source_url END) ORDER BY i.created_at,i.id)
                 FROM family_items i
                 WHERE visible.reply_withdrawn_at IS NULL AND i.profile_id=visible.profile_id AND i.kind IN ('image','pdf')
                   AND i.status IN ('pending','ready','failed')
                   AND (i.id IN (visible.id,visible.project_result_for) OR
                        visible.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',i.id)))
                   -- Keep failures with the request that offers a retry. A
                   -- delivered item has one position across all pages.
                   AND (i.status='failed' OR NOT EXISTS (SELECT FROM turns prior WHERE prior.profile_id=visible.profile_id
                     AND prior.conversation_id=visible.conversation_id AND prior.context_revision=visible.context_revision
                     AND (prior.created_at,prior.id)<(visible.created_at,visible.id)
                     AND (i.id IN (prior.id,prior.project_result_for) OR
                          prior.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',i.id)))))),'[]') AS media,
       coalesce((SELECT json_agg(json_build_object('id',i.id,'title',i.title,'favorite',i.favorite) ORDER BY i.created_at,i.id)
                 FROM family_items i WHERE i.profile_id=visible.profile_id AND i.kind='note' AND i.status='ready'
                 AND (i.id=visible.note_item_id OR i.note_source_turn_id IN (visible.id,visible.project_result_for)
                      OR i.id=(SELECT job.note_item_id FROM turns job WHERE job.id=visible.project_result_for AND job.profile_id=visible.profile_id))
                 AND coalesce((SELECT saved.id FROM turns saved WHERE saved.profile_id=visible.profile_id
                      AND saved.conversation_id=visible.conversation_id AND saved.context_revision=visible.context_revision
                      AND saved.note_item_id=i.id AND saved.status='complete'
                      AND saved.reply_withdrawn_at IS NULL
                      ORDER BY saved.created_at,saved.id LIMIT 1),visible.id)=visible.id),'[]') AS notes,
       coalesce(voice_attempt_id IS NULL AND location_state='requested' AND location_until>now(),false) AS location_requested,
       CASE WHEN status IN ('pending','running') AND deadline<=now() THEN 'failed' ELSE status END AS status
     FROM visible)
     SELECT * FROM history
     WHERE NOT "callOutput" OR receipt OR status IN ('failed','cancelled') OR project IS NOT NULL
       OR json_array_length(files)>0 OR json_array_length(media)>0 OR json_array_length(notes)>0
     ORDER BY created_at DESC, id DESC LIMIT $4`,
      [profile, conversation, before ?? null, limit + 1, ids ?? null, workspaceDeadlineMessage],
    ),
    db.query<CallRow>(
      `WITH page AS (
       SELECT c.*,c.ended_at IS NULL AND c.lease_until<=now() AS expired FROM device_calls c WHERE c.profile_id=$1 AND c.conversation_id=$2
         AND ($5::uuid[] IS NULL OR c.id=ANY($5))
         AND ($3::uuid IS NULL OR (c.started_at,c.id)<(${cursor}))
       ORDER BY c.started_at DESC,c.id DESC LIMIT $4
     ), replies AS MATERIALIZED (
       SELECT call_id,delivery FROM sammy_call_requests WHERE profile_id=$1 AND conversation_id=$2
         AND call_id=ANY(ARRAY(SELECT id FROM page))
     ), notices AS (
       SELECT call_id,CASE WHEN bool_or(delivery='late') THEN 'late'
         WHEN bool_or(delivery='unspoken') THEN 'unspoken' WHEN bool_or(delivery='update') THEN 'update'
         WHEN bool_or(delivery='result') THEN 'result' END AS notice
       FROM replies GROUP BY call_id
     )
     SELECT p.id,CASE WHEN p.ended_at IS NULL AND NOT p.expired THEN p.lease_until END AS expires,to_char(p.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentTime",
       (SELECT t.deadline FROM turns t JOIN voice_attempts a ON t.voice_attempt_id=a.id
         WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.origin_turn_id IS NULL AND a.call_message_id IS NOT NULL
           AND NOT t.voice_note AND NOT t.workspace_turn
           AND t.status IN ('pending','running') AND t.deadline>now() LIMIT 1) AS busy,
       to_char(coalesce(p.ended_at,p.started_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity,
       jsonb_build_object('ended',coalesce(p.ended_at,CASE WHEN p.expired THEN p.lease_until END),
         'reason',CASE WHEN p.expired THEN 'disconnected' ELSE p.end_reason END,
         'notice',notices.notice,
         'title',CASE WHEN p.title_state='ready' THEN (SELECT display_title FROM sammy_title_calls WHERE id=p.id) END,
         'messages',CASE WHEN p.ended_at IS NOT NULL OR p.expired THEN '[]'::jsonb ELSE ${callLines(false)} END) AS call FROM page p LEFT JOIN notices ON notices.call_id=p.id ORDER BY p.started_at DESC,p.id DESC`,
      [
        profile,
        conversation,
        before ?? null,
        limit + 1,
        ids ?? null,
        process.env.SAMMY_SHOW_PENDING_SPOKEN !== "false",
      ],
    ),
  ]);
  const ordered = [...regular.rows, ...calls.rows].sort(
    (a, b) => (b.sentTime ?? "").localeCompare(a.sentTime ?? "") || b.id.localeCompare(a.id),
  );
  const window = ordered.slice(0, limit).reverse();
  const visible = new Set(window.map((row) => row.id));
  const page = regular.rows.filter((row) => visible.has(row.id));
  const candidates: DisplayField[] = calls.rows
    .filter((row) => visible.has(row.id))
    .flatMap((row) => row.call.messages.flatMap(speechReview));
  for (const row of page) {
    if (!row.managed) continue;
    candidates.push({
      id: row.id,
      kind: "question",
      value: row.question,
      display: row.family_display_question,
      memberInput: row.member_input ?? undefined,
    });
    if (row.answer)
      candidates.push({ id: row.id, kind: "answer", value: row.answer, display: row.family_display_answer });
    if (row.project?.title)
      candidates.push({
        id: row.project.id,
        kind: "title",
        value: row.project.title,
        display: row.project.display,
      });
    for (const file of row.files)
      candidates.push({ id: file.id, kind: "filename", value: file.name, display: file.display });
  }
  const displays = await transcriptDisplays(db, profile, candidates, defer);
  const regularItems = page.map(
    ({
      tool_sources,
      handoff,
      managed,
      offsets,
      acknowledged,
      family_display_question,
      family_display_answer,
      files,
      project,
      member_input,
      activity,
      expires,
      canSteer,
      created_at,
      receipt,
      mediaReceipt,
      retry,
      withdrawn,
      reviewId,
      ...turn
    }) => {
      const link =
        project && !withdrawn
          ? {
              id: project.id,
              attempt: project.attempt,
              status: project.status,
              stage: project.stage,
              label:
                project.stage === "running" && project.status === "running" && turn.progress
                  ? isProjectActivity(turn.progress)
                    ? projectActivityLabels[turn.progress]
                    : turn.progress
                  : projectLabels[project.stage],
              title: managed ? (displays.get("title", project.id) ?? "Project") : project.title,
              originalTitle: !managed && handoff ? projectReceipt(handoff)?.title : undefined,
            }
          : null;
      const source =
        !withdrawn && !turn.callOutput && turn.status === "complete"
          ? recordedForecast(tool_sources)
          : undefined;
      const questionPending = displays.isPending("question", turn.id);
      const reviewPending =
        questionPending ||
        displays.isPending("answer", turn.id) ||
        Boolean(project && displays.isPending("title", project.id)) ||
        files.some((file) => displays.isPending("filename", file.id));
      const display = managed ? displays.get("question", turn.id) : turn.question;
      // Only a retry needs the original, reviewed speech outside the transcript.
      const failed =
        ["failed", "cancelled"].includes(turn.status) || turn.media.some((item) => item.status === "failed");
      const retryText = failed ? (retry ?? "") : "";
      const question = turn.callOutput ? retryText : turn.delegated && questionPending ? "" : (display ?? "");
      const hideAnswer = turn.instructionOnly || (turn.callOutput && !receipt);
      const content = hideAnswer
        ? null
        : managed && turn.answer
          ? displays.get("answer", turn.id)!
          : turn.answer;
      const direct = turn.media.find((item) => item.id === turn.id);
      // Keep the dated handoff separate from its live badge. Never rewrite a
      // steering receipt, project result, failure notice or reviewed replacement.
      const start =
        managed &&
        !acknowledged &&
        link &&
        project?.start &&
        content &&
        content === turn.answer &&
        !turn.project_update;
      const answer = start ? projectAcceptance(link.title) : mediaAnswer(content, direct, mediaReceipt);
      return {
        ...turn,
        browserReply: (turn.browserReply && !googleContinuationId(turn.question)) || undefined,
        ...(canSteer && { canSteer }),
        ...(withdrawn && { withdrawn }),
        ...(reviewId && { reviewId }),
        ...(offsets && question === turn.question && { messages: browserMessages(question, offsets) }),
        questionPending,
        reviewPending,
        questionBlocked: managed && question === hiddenMemberMessage && question !== turn.question,
        progress:
          !turn.workspace_turn && turn.progress && isProjectActivity(turn.progress)
            ? projectActivityLabels[turn.progress]
            : turn.progress,
        question:
          googleContinuationId(turn.question) === turn.id
            ? ""
            : googleContinuationId(question)
              ? "Continue with the Google result."
              : question,
        answer: withdrawn ? content : answer,
        project: link,
        files: files.map(({ display, preview, ...file }) => {
          const visible = !managed || (file.output && preview === true);
          return {
            id: file.id,
            name: managed ? displays.get("filename", file.id)! : file.name,
            output: file.output,
            preview: visible,
            favorite: visible ? (file.favorite ?? undefined) : undefined,
            projectTitle: visible && file.output ? (file.projectTitle ?? undefined) : undefined,
            format:
              visible || (!file.output && member_input === "typed")
                ? /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1].toLowerCase()
                : undefined,
          };
        }),
        forecast: source && {
          label: managed ? "Forecast" : forecastDisplayLabel(source.place),
          url: source.url,
          provider: source.provider,
        },
      };
    },
  );
  const byId = new Map<string, Turn>(regularItems.map((row) => [row.id, row]));
  for (const row of calls.rows)
    byId.set(row.id, {
      id: row.id,
      sentTime: row.sentTime,
      replyTime: row.call.ended,
      call: { ...row.call, messages: row.call.messages.map((line) => reviewedLine(line, displays)) },
      reviewPending: row.call.messages.some((line) =>
        speechReview(line).some((field) => displays.isPending(field.kind, field.id)),
      ),
      status: "call",
      question: "",
      answer: null,
      speaker_name: null,
      device: true,
      project: null,
      workspace_turn: false,
      project_update: false,
      location_requested: false,
      files: [],
      media: [],
    });
  const items = window.map((row) => byId.get(row.id)!);
  const activity = window.reduce<string | undefined>(
    (latest, row) => (!latest || row.activity > latest ? row.activity : latest),
    undefined,
  );
  const expirations = page
    .flatMap((row) => [
      row.expires?.getTime(),
      row.project?.expires ? Date.parse(row.project.expires) : undefined,
    ])
    .filter((time): time is number => time !== undefined);
  for (const call of calls.rows)
    if (visible.has(call.id) && call.expires) expirations.push(call.expires.getTime());
  // The composer still waits on an accepted foreground request after hangup.
  const busy = calls.rows[0]?.busy;
  if (busy) expirations.push(busy.getTime());
  const expires = expirations.length ? Math.min(...expirations) : undefined;
  return {
    ...(busy && { callBusy: true }),
    ...(displays.pending && { reviewPending: true }),
    ...(activity && { activity }),
    ...(expires && { expires }),
    items,
    next: ordered.length > limit ? items[0].id : null,
  };
}

export type ThreadPage = Awaited<ReturnType<typeof readThreads>>;
export type TurnPage = Awaited<ReturnType<typeof readTurns>>;

export async function projectChoices(
  client: PoolClient,
  profile: string,
  conversation: string,
  revision: number,
  id?: string,
) {
  const { rows } = await client.query<{
    id: string;
    title: string;
    archived: boolean;
    status?: ProjectStatus["stage"] | null;
    attempt?: string | null;
    prompt?: string | null;
    running?: boolean;
    game: { filename: string; description: string; ref: string; version: number | null } | null;
  }>(
    `SELECT c.id, c.archived, stage AS status, j.id AS attempt,
       CASE WHEN stage='waiting' THEN j.family_display_answer END AS prompt,
       stage IN ('running','queued','review') AS running,
       CASE WHEN c.private_google_title OR first_turn.private_google THEN 'Project'
         ELSE coalesce(c.project_title,c.chat_title,left(first_turn.question,80)) END AS title, game.release AS game
     FROM conversations c
     LEFT JOIN LATERAL (${recentProjectAttempt("$3")}) j ON true
     LEFT JOIN LATERAL (
       SELECT json_build_object('filename',f.family_display_name,'description',left(t.family_display_answer,240),
         'ref','file:'||f.id,'version',v.number) AS release
       FROM turns t JOIN chat_files f ON f.turn_id=t.id AND f.profile_id=t.profile_id
       LEFT JOIN saved_versions v ON v.profile_id=f.profile_id AND v.ref='file:'||f.id
       WHERE t.profile_id=$1 AND t.conversation_id=c.id AND t.context_revision=$3
         AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND (t.origin_turn_id IS NOT NULL OR t.version_copy) AND NOT t.private_google AND NOT c.private_google_title
         AND f.output AND f.family_preview_approved AND f.name ~* '[.]gbc?$'
       ORDER BY t.created_at DESC,t.id DESC LIMIT 1
     ) game ON true
     JOIN conversations home ON home.id=$2 AND home.profile_id=c.profile_id
     LEFT JOIN LATERAL (SELECT coalesce(t.family_display_question,t.question) AS question,t.private_google FROM turns t
                        WHERE t.conversation_id=c.id AND t.context_revision=$3 AND t.reply_withdrawn_at IS NULL
                        ORDER BY t.created_at,t.id LIMIT 1) first_turn ON true
     LEFT JOIN LATERAL (SELECT max(${turnActivity("t")}) AS activity FROM turns t WHERE t.conversation_id=c.id AND t.context_revision=$3) latest ON true
     WHERE c.profile_id=$1 AND NOT c.is_main AND latest.activity IS NOT NULL
       AND (CASE WHEN $4::uuid IS NULL THEN NOT c.archived AND (c.project_title IS NOT NULL OR c.id=$2)
                  ELSE c.id=$4 END)
     ORDER BY latest.activity DESC,c.id LIMIT 40`,
    [profile, conversation, revision, id ?? null],
  );
  return rows;
}
