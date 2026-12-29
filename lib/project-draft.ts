import { transaction } from "./db";
import { liveTurn, type Scope, type Turn } from "./family-context";
import { nativeProjectState } from "./native-project-result";
import { lockProjectLease, workspaceWorkerScope } from "./project-worker-lease";
import { checkpointSources, type CheckpointStatus } from "./project-checkpoint";
import { isGameRom } from "./workspace-files";
import type { PoolClient } from "pg";

// Running/failed drafts belong to their retry lineage. A completed, verified
// game held for a quality correction can also resume inside its game project.
const approvedGame = `EXISTS (
      SELECT 1 FROM chat_files f WHERE f.turn_id=t.id AND f.profile_id=t.profile_id AND f.output AND f.family_preview_approved
        AND (lower(f.name) LIKE '%.gbc' OR lower(f.name) LIKE '%.gb'))`;
const waitingGameDraft = `t.project_game_draft AND t.project_waiting_for_input AND t.project_checkpoint_status='complete'
    AND NOT EXISTS (SELECT 1 FROM turns newer
      WHERE newer.profile_id=t.profile_id AND newer.conversation_id=t.conversation_id AND newer.context_revision=t.context_revision
        AND newer.workspace_turn AND newer.requested_output='gbc' AND newer.status='complete'
        AND (NOT newer.project_waiting_for_input OR newer.project_game_draft)
        AND (newer.created_at,newer.id)>(t.created_at,t.id))`;

const checkpointAvailable =
  "t.project_checkpoint IS NOT NULL AND (NOT t.checkpoint_web OR $4) AND (NOT t.checkpoint_images OR $5)";
const attemptChain = `
  WITH RECURSIVE attempts AS (
    SELECT id,project_retry_of FROM turns WHERE id=$6 AND profile_id=$1 AND conversation_id=$2 AND context_revision=$3
    UNION SELECT t.id,t.project_retry_of FROM turns t JOIN attempts a ON t.id=a.project_retry_of
    WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND t.status='failed'
  )`;

const priorCheckpoint = (game: boolean) => `
  ${attemptChain}
  SELECT t.id,t.project_checkpoint_status,t.project_game_draft
  FROM turns t LEFT JOIN attempts a ON t.id=a.id
  WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND NOT t.private_google AND t.reply_withdrawn_at IS NULL
    AND ((${checkpointAvailable} AND (a.id IS NOT NULL OR (t.status='complete' AND ${game ? approvedGame : "NOT t.project_game_draft"})))
      ${game ? `OR (t.status='complete' AND ${waitingGameDraft})` : ""})
  ORDER BY (t.id=$6) DESC,(a.id IS NOT NULL) DESC,t.created_at DESC,t.id LIMIT 1`;

export const previousProjectCheckpoint = priorCheckpoint(false);
export const previousGameCheckpoint = priorCheckpoint(true);

export async function selectedProjectCheckpoint(
  client: PoolClient,
  profileId: string,
  threadId: string,
  releaseId: string,
  turn: Pick<Turn, "context_revision" | "allow_web" | "allow_images">,
  attemptId?: string,
) {
  const {
    rows: [checkpoint],
  } = await client.query<{
    id: string;
    project_checkpoint_status: CheckpointStatus;
    project_game_draft: boolean;
  }>(
    `SELECT id,project_checkpoint_status,project_game_draft FROM turns
     WHERE id=$1 AND profile_id=$2 AND conversation_id=$3 AND (context_revision=$4 OR retained_asset_revision=$4) AND NOT private_google
       AND status='complete' AND reply_withdrawn_at IS NULL AND project_checkpoint_status='complete'
       AND NOT project_game_draft AND EXISTS (SELECT FROM chat_files f WHERE f.turn_id=turns.id AND f.profile_id=$2
         AND f.output AND f.family_preview_approved)
       AND project_checkpoint IS NOT NULL AND (NOT checkpoint_web OR $5) AND (NOT checkpoint_images OR $6)`,
    [releaseId, profileId, threadId, turn.context_revision, turn.allow_web, turn.allow_images],
  );
  // A selected older release must never silently advance to the project's
  // latest result. Only the same accepted edit or an explicit retry of it
  // may carry more recent, private work on top of that exact selection.
  if (attemptId && checkpoint) {
    const {
      rows: [progress],
    } = await client.query<{
      id: string;
      project_checkpoint_status: CheckpointStatus | null;
      project_game_draft: boolean;
    }>(
      `${attemptChain}
       SELECT t.id,t.project_checkpoint_status,t.project_game_draft
       FROM attempts a JOIN turns t ON t.id=a.id JOIN turns current ON current.id=$6
       WHERE t.asset_ref=current.asset_ref AND t.asset_root=current.asset_root
         AND t.status IN ('failed','running') AND NOT t.private_google AND t.reply_withdrawn_at IS NULL
         AND ${checkpointAvailable}
       ORDER BY (t.id=$6) DESC,t.created_at DESC,t.id DESC LIMIT 1`,
      [profileId, threadId, turn.context_revision, turn.allow_web, turn.allow_images, attemptId],
    );
    if (progress) return progress;
  }
  return checkpoint;
}

const priorDelivery = (game: boolean) => `
  SELECT delivered.id, delivered.project_checkpoint_status,
    (source.id IS NULL OR (source.created_at,source.id)<(delivered.created_at,delivered.id)) AS newer_than_sources
  FROM turns delivered
  LEFT JOIN turns source ON source.id=$5 AND source.profile_id=$1 AND source.conversation_id=$2 AND source.context_revision=$3
  WHERE delivered.profile_id=$1 AND delivered.conversation_id=$2 AND delivered.context_revision=$3
    AND delivered.id<>$4 AND delivered.status='complete' AND NOT delivered.private_google AND delivered.reply_withdrawn_at IS NULL
    AND EXISTS (SELECT 1 FROM chat_files f WHERE f.turn_id=delivered.id AND f.profile_id=$1 AND f.output AND f.family_preview_approved
      ${game ? "AND (lower(f.name) LIKE '%.gbc' OR lower(f.name) LIKE '%.gb')" : ""})
  ORDER BY delivered.created_at DESC,delivered.id DESC LIMIT 1`;

export const latestProjectDelivery = priorDelivery(false);
export const latestGameDelivery = priorDelivery(true);

// Version numbers count this project's actual deliveries, including versions
// whose sources are no longer available under the member's current permissions.
export const gameReleaseSources = (open: boolean) => `
  WITH releases AS (
    SELECT t.id, row_number() OVER (ORDER BY t.created_at,t.id) AS version, t.created_at,
      CASE WHEN t.reply_withdrawn_at IS NULL THEN substr(t.family_display_answer,1,300) END AS description,
      t.reply_withdrawn_at IS NULL AND t.project_checkpoint_status='complete' AND t.project_checkpoint IS NOT NULL
        AND (NOT t.checkpoint_web OR $4) AND (NOT t.checkpoint_images OR $5) AS available
    FROM turns t WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3 AND t.status='complete'
      AND NOT t.private_google AND NOT t.project_game_draft AND (t.deleted_game_release OR ${approvedGame}))
  ${
    open
      ? "SELECT t.id,t.project_checkpoint FROM releases r JOIN turns t ON t.id=r.id WHERE r.version=$6 AND r.available"
      : "SELECT r.version,r.created_at,r.description,r.available FROM releases r ORDER BY r.version DESC LIMIT 50"
  }`;

export function withheldGameCheckpoint(
  verdict: string,
  filename: string | undefined,
  privateGoogle: boolean,
  checkedFeedback: boolean,
  snapshot?: { status: CheckpointStatus; bytes?: Buffer },
) {
  if (
    !privateGoogle &&
    checkedFeedback &&
    isGameRom(filename) &&
    /^(?:REVISE|PROGRESS) /u.test(verdict) &&
    snapshot?.status === "complete" &&
    snapshot.bytes
  ) {
    return { gameDraft: true as const, checkpoint: snapshot.bytes, checkpointStatus: snapshot.status };
  }
}

// Keep the capabilities the source actually used, including inherited ones.
// Merely having a tool switched on must not make every creation depend on it.
export async function inheritSourcePermissions(client: PoolClient, scope: Scope, source: string) {
  await lockProjectLease(client, scope);
  await client.query(
    `UPDATE turns t SET
      checkpoint_web=coalesce(t.checkpoint_web,false) OR coalesce(s.checkpoint_web,false),
      checkpoint_images=coalesce(t.checkpoint_images,false) OR coalesce(s.checkpoint_images,false)
    FROM turns s WHERE t.id=$1 AND t.profile_id=$2 AND s.id=$3 AND s.profile_id=t.profile_id
      AND s.conversation_id=t.conversation_id AND s.id<>t.id`,
    [scope.id, scope.profileId, source],
  );
}

export async function storeCheckpoint(
  client: PoolClient,
  scope: Scope,
  bytes: Buffer,
  index: ReturnType<typeof checkpointSources>,
  nativeStep?: string,
) {
  // A validated native submission can arrive while workers reconnect. A stale
  // step must never overwrite a replacement step's files, even if working.
  const stored = await client.query(
    `UPDATE turns t SET project_checkpoint=$3,project_sources=$4,
      checkpoint_web=coalesce(t.checkpoint_web,false) OR j.web_requests<>'{}'::jsonb,
      checkpoint_images=coalesce(t.checkpoint_images,false) OR j.illustrations<>'{}'::jsonb
    FROM workspace_jobs j WHERE t.id=$1 AND t.profile_id=$2 AND j.turn_id=t.id AND j.profile_id=t.profile_id
    AND NOT j.native_private_google AND NOT t.private_google
    AND (($5::text IS NULL AND j.phase='working') OR
      (j.phase IN ('queued','working') AND j.continuation->>'nativeKey'=$5))`,
    [scope.id, scope.profileId, bytes, JSON.stringify(index), nativeStep ?? null],
  );
  return Boolean(stored.rowCount);
}

export async function saveProjectDraft(scope: Scope, bytes: Buffer, native?: { session: string; key: string }) {
  const index = checkpointSources(bytes);
  if (!index.some((file) => file.bytes > 0)) return false;
  return transaction(async (client) => {
    const run = native && (await nativeProjectState(client, scope, native.session));
    if (native && run?.key !== native.key) return false;
    const turn = run?.turn ?? (await liveTurn(client, scope));
    await lockProjectLease(client, scope);
    if (!turn?.allow_workspace || !turn.workspace_turn || turn.conversation_mode !== "managed")
      throw new Error("Workspace turn expired");
    await client.query(workspaceWorkerScope);
    return storeCheckpoint(client, scope, bytes, index, run?.key);
  });
}
