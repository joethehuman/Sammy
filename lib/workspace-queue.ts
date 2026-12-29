import type { PoolClient } from "pg";
import { verifierConfig } from "./managed-config";
import { directTurnScope } from "./agent-binding";
import { liveTurn, type Scope } from "./family-context";
import { attachmentError } from "./workspace-files";

// The whole project, including queue waits, reconnects and rate-limit pauses,
// shares this deadline. Individual Harness runs have no separate timer.
// SAMMY_PROJECT_DEADLINE_MINUTES sets the delegated deadline; a project started
// directly in its thread gets two thirds of it.
export function projectDeadlineMinutes() {
  const configured = Number(process.env.SAMMY_PROJECT_DEADLINE_MINUTES);
  const delegated = Number.isInteger(configured) && configured >= 5 && configured <= 180 ? configured : 45;
  return { delegated, direct: Math.max(5, Math.round((delegated * 2) / 3)) };
}

export async function queueWorkspace(client: PoolClient, scope: Scope, files: File[] = []) {
  const config = verifierConfig();
  const turn = await liveTurn(client, scope);
  if (!config || !turn?.allow_workspace || scope.sessionId !== directTurnScope(scope.profileId) || turn.voice)
    throw new Error("The project computer is unavailable.");
  if (attachmentError(files)) throw new Error("Invalid attachments.");
  const minutes = projectDeadlineMinutes();
  await client.query(
    `UPDATE turns SET workspace_turn=true,deadline=now()+make_interval(mins=>CASE WHEN origin_turn_id IS NULL THEN $2::int ELSE $3::int END)
    WHERE id=$1`,
    [scope.id, minutes.direct, minutes.delegated],
  );
  for (const [position, file] of files.entries()) {
    await client.query(
      "INSERT INTO chat_files(profile_id,turn_id,name,content,position) VALUES($1,$2,$3,$4,$5)",
      [scope.profileId, scope.id, file.name, Buffer.from(await file.arrayBuffer()), position],
    );
  }
  await client.query(
    "INSERT INTO workspace_jobs(profile_id,turn_id,config_id,computer_requested,asset_input,saved_followup,worker_version) VALUES($1,$2,$3,false,$4,true,2)",
    [scope.profileId, scope.id, config, Boolean(turn.asset_ref)],
  );
  // PostgreSQL delivers this only after the handoff commits. The job row is durable.
  await client.query("NOTIFY sammy_project_ready");
}
