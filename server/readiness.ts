import type { ServerResponse } from "node:http";
import { Pool } from "pg";
import { databaseConfigured, databasePoolOptions } from "../lib/db";
import { webOrigin } from "../lib/web-origin";
import { runtimeRestricted } from "../lib/db-scope";

const requiredDatabaseCapabilities = `
  SELECT ${runtimeRestricted} AND
    pg_catalog.has_schema_privilege('public', 'USAGE') AND
    (SELECT count(*)=7 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.profiles'::regclass
      AND tgname IN ('revoke_pending_work','change_profile_capabilities','revoke_browser_cache','change_device_context','change_note_stream','change_location','bump_profile_identity')
      AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.family_memories'::regclass
      AND tgname='stamp_memory_identity' AND tgenabled IN ('O','A')) AND
    pg_catalog.has_table_privilege('public.sammy_recall_memories','SELECT') AND
    pg_catalog.has_column_privilege('public.profiles','identity_revision','SELECT') AND
    NOT pg_catalog.has_column_privilege('public.profiles','identity_revision','UPDATE') AND
    NOT pg_catalog.has_column_privilege('public.profiles','identity_changed_at','UPDATE') AND
    pg_catalog.has_column_privilege('public.family_memories','profile_independent','UPDATE') AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.device_pairings'::regclass
      AND polname = 'owner_pairing_assignment' AND polcmd = 'w' AND NOT polpermissive) AND
    pg_catalog.has_column_privilege('public.profiles','location_revision','SELECT') AND
    NOT pg_catalog.has_column_privilege('public.profiles','location_revision','UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles','device_context_revision','SELECT') AND
    pg_catalog.has_column_privilege('public.profiles','stream_notes','UPDATE') AND
    pg_catalog.has_column_privilege('public.chat_files','requires_images','SELECT') AND
    pg_catalog.has_column_privilege('public.households','reply_review_days','UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_reply_review_days()', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_claim_speech_review(uuid)', 'EXECUTE') AND
    NOT pg_catalog.has_column_privilege('public.reply_reviews','expires_at','UPDATE') AND
    pg_catalog.has_table_privilege('public."user"', 'SELECT') AND
    pg_catalog.has_table_privilege('public.session', 'SELECT') AND
    pg_catalog.has_table_privilege('public.profiles', 'SELECT') AND
    pg_catalog.has_table_privilege('public.turns', 'INSERT') AND
    pg_catalog.has_table_privilege('public.turns', 'UPDATE') AND
    pg_catalog.has_table_privilege('public.workspace_jobs', 'INSERT') AND
    pg_catalog.has_table_privilege('public.managed_runs', 'INSERT') AND
    pg_catalog.has_table_privilege('public.browser_turn_jobs', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'project_discussion_for', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'project_answer_to', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'typed_question_approved', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'web_reply_approved', 'UPDATE') AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.turns'::regclass
      AND tgname='retire_chat_review' AND tgenabled IN ('O','A')) AND
    pg_catalog.has_column_privilege('public.turns', 'browser_message_offsets', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'browser_steer_ids', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.family_items', 'media_failure', 'UPDATE') AND
    pg_catalog.has_table_privilege('public.saved_versions', 'SELECT') AND
    pg_catalog.has_table_privilege('public.saved_versions', 'INSERT') AND
    pg_catalog.has_column_privilege('public.saved_versions', 'request_id', 'UPDATE') AND
    pg_catalog.has_table_privilege('public.sammy_version_sources', 'SELECT') AND
    pg_catalog.has_table_privilege('public.reply_reviews', 'SELECT') AND
    pg_catalog.has_column_privilege('public.reply_reviews', 'detail', 'INSERT') AND
    pg_catalog.has_column_privilege('public.reply_reviews', 'assessment', 'UPDATE') AND
    NOT pg_catalog.has_column_privilege('public.reply_reviews', 'detail', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_review_access(uuid,uuid,uuid,timestamptz)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_expire_reply_reviews()', 'EXECUTE') AND
    pg_catalog.has_table_privilege('public.media_upload_cleanup', 'INSERT') AND
    pg_catalog.has_table_privilege('public.media_upload_cleanup', 'DELETE') AND
    pg_catalog.has_column_privilege('public.workspace_jobs', 'native_submission', 'SELECT') AND
    pg_catalog.has_column_privilege('public.workspace_jobs', 'lease_token', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.households', 'allow_workspace', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'project_game_draft', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.workspace_jobs', 'game_source_turn', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.chat_files', 'game_ram', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.chat_files', 'game_save_revision', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_pending_google_approvals()', 'EXECUTE') AND
    pg_catalog.has_column_privilege('public.profiles','google_consent_id','SELECT') AND
    pg_catalog.has_column_privilege('public.profiles','google_consent_id','UPDATE') AND
    pg_catalog.has_column_privilege('public.google_workspace_actions', 'draft_reviewed', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'private_google', 'SELECT') AND
    pg_catalog.has_column_privilege('public.turns', 'project_checkpoint_status', 'SELECT') AND
    pg_catalog.has_column_privilege('public.turns', 'retained_asset_revision', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'memory_revision', 'SELECT') AND
    pg_catalog.has_column_privilege('public.profiles', 'preferred_name', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'gender_or_pronouns', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'birthday', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'age_band', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'permit_web', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.profiles', 'access_epoch', 'SELECT') AND
    NOT pg_catalog.has_column_privilege('public.profiles', 'allow_devices', 'UPDATE') AND
    NOT pg_catalog.has_column_privilege('public.profiles', 'household_web', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.instruction_revisions', 'guidance', 'INSERT') AND
    NOT pg_catalog.has_column_privilege('public.instruction_revisions', 'guidance', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_active_instructions()', 'EXECUTE') AND
    pg_catalog.has_table_privilege('public.sammy_memory_inputs', 'SELECT') AND
    pg_catalog.has_table_privilege('public.sammy_member_statements', 'SELECT') AND
    pg_catalog.has_column_privilege('public.turns', 'memory_excluded', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.device_call_messages', 'memory_attempt', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_due_memory(boolean)', 'EXECUTE') AND
    pg_catalog.has_table_privilege('public.sammy_call_requests', 'SELECT') AND
    pg_catalog.has_column_privilege('public.device_call_messages', 'request_key', 'SELECT') AND
    pg_catalog.has_column_privilege('public.device_call_messages', 'selection_key', 'SELECT') AND
    pg_catalog.has_table_privilege('public.sammy_title_calls', 'SELECT') AND
    pg_catalog.has_column_privilege('public.device_call_messages', 'reply_request_id', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.device_call_messages', 'reply_approved', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.voice_attempts', 'call_id', 'INSERT') AND
    pg_catalog.has_column_privilege('public.device_calls', 'title_state', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.device_calls', 'title_attempt', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.device_calls', 'title_due', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.device_calls', 'display_title', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_call_request_key(uuid,uuid,boolean)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_due_call_title()', 'EXECUTE') AND
    pg_catalog.has_column_privilege('public.turns', 'model_settings', 'SELECT') AND
    pg_catalog.has_column_privilege('public.family_items', 'media_object_key', 'SELECT') AND
    pg_catalog.has_column_privilege('public.family_items', 'edit_request', 'UPDATE') AND
    pg_catalog.has_column_privilege('public.turns', 'asset_ref', 'UPDATE') AND
    pg_catalog.has_function_privilege('public.sammy_delete_project_version(uuid)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_quiet_window()', 'EXECUTE') AND
    pg_catalog.to_regprocedure('public.sammy_next_quiet_change(timestamptz,text,time,time)') IS NOT NULL AND
    pg_catalog.has_function_privilege('public.sammy_device_profile(bytea)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_due_browser_turns(integer)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_claim_image(boolean,integer)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_claim_media_cleanup()', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_finish_media_cleanup(text,uuid)', 'EXECUTE') AND
    pg_catalog.has_function_privilege('public.sammy_household_models()', 'EXECUTE')
    AS ready
`;

function configured() {
  return (
    databaseConfigured() &&
    (process.env.BETTER_AUTH_SECRET?.trim().length ?? 0) >= 32 &&
    Boolean(webOrigin(process.env.BETTER_AUTH_URL))
  );
}

export function createReadiness(
  pool = new Pool({
    ...databasePoolOptions,
    max: 1,
    connectionTimeoutMillis: 500,
    statement_timeout: 500,
    query_timeout: 750,
    allowExitOnIdle: true,
  }),
  checkConfig = configured,
) {
  let pending: Promise<boolean> | undefined;
  let stopping = false;
  pool.on("error", () => {
    /* The next readiness check retries the connection. */
  });
  async function check() {
    if (stopping || !checkConfig()) return false;
    // Share one bounded probe across platform checks and worker startup.
    pending ??= pool
      .query<{ ready: boolean }>(requiredDatabaseCapabilities)
      .then(
        ({ rows }) => rows[0]?.ready === true,
        () => false,
      )
      .finally(() => {
        pending = undefined;
      });
    return (await pending) && !stopping;
  }
  return {
    check,
    async respond(res: ServerResponse, method: "GET" | "HEAD") {
      const ready = await check();
      res.writeHead(ready ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(method === "HEAD" ? undefined : JSON.stringify({ status: ready ? "ready" : "unavailable" }));
    },
    close() {
      stopping = true;
      return pool.end();
    },
  };
}
