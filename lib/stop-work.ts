import type { PoolClient } from "pg";

// The caller holds the profile lock. A button or model supplies an exact
// turn id, never a title or "whatever happens to be running now".
export async function stopMedia(client: PoolClient, profile: string, conversation: string, id: string) {
  const result = await client.query(
    `UPDATE family_items i SET status='failed',media_failure='cancelled',
       job_input=NULL,edit_request=NULL,lease_until=NULL,lease_token=NULL
     FROM turns t JOIN profiles p ON p.id=t.profile_id AND p.context_revision=t.context_revision
     WHERE i.profile_id=$1 AND i.id=$3 AND i.kind IN ('image','pdf') AND i.status='pending'
       AND t.id=i.id AND t.profile_id=i.profile_id AND t.conversation_id=$2
       AND t.origin_turn_id IS NULL AND t.status='complete' AND t.reply_withdrawn_at IS NULL
       AND NOT t.private_google AND NOT i.private_google RETURNING i.kind`,
    [profile, conversation, id],
  );
  return result.rows[0]?.kind as "image" | "pdf" | undefined;
}

export async function stopBrowserWork(client: PoolClient, profile: string, conversation: string, id: string) {
  const result = await client.query(
    `UPDATE turns t SET status='cancelled' FROM profiles p
     WHERE t.profile_id=$1 AND t.id=$3 AND p.id=t.profile_id AND p.context_revision=t.context_revision
       AND t.status IN ('pending','running') AND t.deadline>clock_timestamp() AND t.reply_withdrawn_at IS NULL
       AND (t.conversation_id=$2 OR EXISTS (
         SELECT FROM turns origin WHERE origin.id=t.origin_turn_id AND origin.profile_id=t.profile_id
           AND origin.conversation_id=$2 AND origin.context_revision=t.context_revision
           AND origin.reply_withdrawn_at IS NULL))
       AND ((t.origin_turn_id IS NOT NULL AND t.workspace_turn)
         OR (t.voice_attempt_id IS NULL AND t.origin_turn_id IS NULL AND
           (NOT t.workspace_turn OR EXISTS (SELECT FROM browser_turn_jobs b WHERE b.turn_id=t.id AND b.profile_id=$1))))`,
    [profile, conversation, id],
  );
  return Boolean(result.rowCount || (await stopMedia(client, profile, conversation, id)));
}
