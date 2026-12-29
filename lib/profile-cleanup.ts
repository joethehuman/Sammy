import { transaction } from "./db";
import { purgeProfileMedia } from "./family-media";
import { startWorkerLoop } from "./worker-loop";

// Deletion tombstones survive the profile so private media removal can be retried.
export function startProfileCleanup() {
  return startWorkerLoop(
    async (signal) => {
      // Claim by pushing the next attempt out, then purge Spaces outside any
      // transaction so slow object deletes never hold a database connection.
      const row = await transaction(async (client) => {
        if (signal.aborted) return;
        await client.query("SELECT set_config('sammy.lifecycle','worker',true)");
        const {
          rows: [claimed],
        } = await client.query(
          `UPDATE profile_agents SET next_attempt=now()+interval '10 minutes' WHERE profile_id=(
          SELECT profile_id FROM profile_agents WHERE desired='removed' AND state='deleting' AND next_attempt<=now()
          ORDER BY next_attempt LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING profile_id,purge_media`,
        );
        return claimed as { profile_id: string; purge_media: boolean } | undefined;
      });
      if (!row || signal.aborted) return;
      let purged = true;
      try {
        if (row.purge_media) await purgeProfileMedia(row.profile_id);
      } catch {
        purged = false;
      }
      await transaction(async (client) => {
        await client.query("SELECT set_config('sammy.lifecycle','worker',true)");
        await client.query(
          purged
            ? "UPDATE profile_agents SET state='deleted',next_attempt=NULL,purge_media=false WHERE profile_id=$1"
            : "UPDATE profile_agents SET next_attempt=now()+interval '5 minutes' WHERE profile_id=$1",
          [row.profile_id],
        );
      });
    },
    15_000,
    "Deleted profile cleanup will retry.",
  );
}
