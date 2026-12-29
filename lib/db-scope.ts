import type { PoolClient, QueryResultRow } from "pg";
import { transaction } from "./db.ts";

// Check policies in the same query that initializes each transaction. A migration
// rollback or an accidentally privileged login must fail before reading household data.
export const runtimeRestricted = `(SELECT bool_and(pg_catalog.row_security_active(relation)
  AND NOT pg_catalog.has_table_privilege(current_user, relation, 'TRUNCATE'))
  FROM unnest(ARRAY['public.households','public.memberships','public.profiles','public.conversations',
    'public.turns','public.approved_facts','public.saved_items','public.voice_bindings',
    'public.voice_attempts','public.device_pairings','public.profile_agents','public.family_memories','public.family_items',
    'public.profile_usage_events','public.household_billing','public.chat_files','public.workspace_jobs',
    'public.household_model_settings','public.instruction_revisions','public.managed_sessions','public.managed_runs','public.managed_session_cleanup',
    'public.google_workspace_accounts','public.google_workspace_actions','public.media_upload_cleanup',
    'public.saved_versions','public.history_revisions','public.browser_turn_jobs','public.project_reviews','public.reply_reviews',
    'public.device_calls','public.device_call_messages']::regclass[]) AS relation)`;

function requireRestricted(restricted: boolean) {
  if (!restricted)
    throw new Error("Runtime database login requires active household row policies and restricted grants.");
}

// ownerId comes from the verified web session. Agent profileId comes from its
// authenticated binding, or from the profile captured at managed-turn dispatch.
export async function setProfileScope(client: PoolClient, profileId: string, ownerId = "") {
  const { rows } = await client.query<{ restricted: boolean }>(
    `SELECT set_config('sammy.profile',$1,true), set_config('sammy.owner',$2,true), ${runtimeRestricted} AS restricted`,
    [profileId, ownerId],
  );
  requireRestricted(rows[0].restricted);
}

export async function setDeviceScope(client: PoolClient, digest: Buffer) {
  const { rows } = await client.query<{ profile: string; restricted: boolean }>(
    `SELECT set_config('sammy.profile', coalesce(public.sammy_device_profile($1)::text,''), true) AS profile,
     set_config('sammy.owner','',true), ${runtimeRestricted} AS restricted`,
    [digest],
  );
  requireRestricted(rows[0].restricted);
  return rows[0].profile || null;
}

export async function setPairingProof(client: PoolClient, kind: "code_hash" | "poll_hash", digest: Buffer) {
  const { rows } = await client.query<{ restricted: boolean }>(
    `SELECT set_config($1,$2,true), ${runtimeRestricted} AS restricted`,
    [`sammy.${kind}`, digest.toString("hex")],
  );
  requireRestricted(rows[0].restricted);
}

export function scopedDb(profileId: string, ownerId = "") {
  return {
    async query<T extends QueryResultRow = QueryResultRow>(sql: string, values: unknown[] = []) {
      return transaction(async (client) => {
        await setProfileScope(client, profileId, ownerId);
        return client.query<T>(sql, values);
      });
    },
  };
}
