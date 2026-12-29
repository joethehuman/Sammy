import type { PoolClient } from "pg";
import { workspaceWorkerScope } from "./project-worker-lease";
import { transaction } from "./db";
import { liveTurn, type Scope } from "./family-context";

export type NativeSubmission = {
  answer: string;
  output?: string;
  keep?: string[];
  needsInput?: boolean;
  googleApproval?: string;
};

// The Harness run keeps working while its worker waits to reconnect (a queued
// job). Its tools and submit_result stay available as long as that exact run is
// the current native step.
export async function nativeProjectState(client: PoolClient, scope: Scope, session: string) {
  const turn = await liveTurn(client, scope);
  if (!turn?.allow_workspace || !turn.workspace_turn || turn.conversation_mode !== "managed") return;
  await client.query(workspaceWorkerScope);
  const {
    rows: [run],
  } = await client.query<{ key: string; consumed: string[]; private_google: boolean }>(
    `SELECT r.step AS key, j.continuation->'consumed' AS consumed, j.native_private_google AS private_google
     FROM workspace_jobs j
     JOIN managed_sessions s ON s.project_turn_id=j.turn_id AND s.profile_id=j.profile_id AND s.context_revision=$4
     JOIN managed_runs r ON r.binding_id=s.id AND r.turn_id=j.turn_id AND r.profile_id=j.profile_id
     WHERE j.turn_id=$1 AND j.profile_id=$2 AND j.phase IN ('working','queued') AND s.remote_id=$3 AND s.project_tool_fingerprint IS NOT NULL
       AND r.step=j.continuation->>'nativeKey' AND r.state IN ('sending','running')
       AND NOT EXISTS (
         SELECT FROM turns t WHERE t.profile_id=j.profile_id AND t.steers_turn_id=j.turn_id
           AND NOT (coalesce(j.continuation->'consumed','[]'::jsonb) ? t.id::text)
       )`,
    [scope.id, scope.profileId, session, turn.context_revision],
  );
  if (run) return { ...run, private_google: run.private_google || turn.private_google, turn };
}

export async function recordNativeSubmission(
  client: PoolClient,
  scope: Scope,
  key: string,
  submission: NativeSubmission,
) {
  const { rowCount } = await client.query(
    `UPDATE workspace_jobs SET native_submission=jsonb_build_object('key',$3::text,'result',$4::jsonb)
     WHERE turn_id=$1 AND profile_id=$2 AND continuation->>'nativeKey'=$3
       AND (native_submission->>'key' IS DISTINCT FROM $3 OR native_submission->'result'->>'googleApproval' IS NULL)`,
    [scope.id, scope.profileId, key, JSON.stringify(submission)],
  );
  return Boolean(rowCount);
}

export function readNativeProjectResult(scope: Scope, key?: string) {
  return transaction(async (client) => {
    if (!(await liveTurn(client, scope))) return;
    await client.query(workspaceWorkerScope);
    const {
      rows: [row],
    } = await client.query<{
      submission: NativeSubmission | null;
      privateGoogle: boolean;
      gameSourceTurn: string | null;
      googleLinks: string[];
    }>(
      `SELECT CASE WHEN native_submission->>'key'=$3 THEN native_submission->'result' END AS submission,
          native_private_google AS "privateGoogle", game_source_turn AS "gameSourceTurn", native_google_links AS "googleLinks" FROM workspace_jobs WHERE turn_id=$1 AND profile_id=$2`,
      [scope.id, scope.profileId, key ?? null],
    );
    return row;
  });
}
