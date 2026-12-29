import type { PoolClient } from "pg";

export const workspaceWorkerScope =
  "SELECT set_config('sammy.workspace_worker','on',true),set_config('sammy.asset_worker','on',true),set_config('sammy.saved_followup_worker','on',true),set_config('sammy.worker_version','2',true)";

export class ProjectWorkerDetached extends Error {
  constructor(options?: ErrorOptions) {
    super("Project worker detached", options);
  }
}

export class ProjectRunStopped extends Error {
  constructor() {
    super("Workspace turn expired");
  }
}

// The same transaction must keep this lock through any worker-owned write.
// Native MCP actions use the run's capability and can arrive between workers.
export async function lockProjectLease(client: PoolClient, scope: { id: string; projectLease?: string }) {
  if (!scope.projectLease) return;
  try {
    await client.query(workspaceWorkerScope);
    const result = await client.query(
      "SELECT 1 FROM workspace_jobs WHERE turn_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() FOR UPDATE",
      [scope.id, scope.projectLease],
    );
    if (result.rowCount) return;
  } catch (cause) {
    throw new ProjectWorkerDetached({ cause });
  }
  throw new ProjectWorkerDetached();
}
