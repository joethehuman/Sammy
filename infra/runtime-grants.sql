-- Baseline application permissions, applied on every migration as the schema
-- owner. Rebuild direct table and column grants, including the intentionally
-- inaccessible ledger, worker credentials and review counters. Leave unrelated
-- objects and other roles alone. Later migrations extend this list separately.
REVOKE ALL PRIVILEGES ON
  public."user", public.session, public.account, public.verification, public."rateLimit",
  public.sammy_migrations, public.households, public.memberships, public.profiles,
  public.profile_links, public.household_model_settings, public.household_billing,
  public.profile_usage_events, public.history_revisions,
  public.conversations, public.turns, public.browser_turn_jobs, public.project_reviews,
  public.reply_reviews, public.reply_review_totals,
  public.approved_facts, public.family_memories, public.saved_items, public.family_items,
  public.chat_files, public.saved_versions, public.media_upload_cleanup,
  public.voice_bindings, public.device_pairings, public.device_pairing_limits,
  public.device_calls, public.device_call_messages, public.voice_attempts,
  public.profile_agents, public.managed_sessions, public.managed_runs, public.managed_session_cleanup,
  public.workspace_jobs, public.workspace_grant, public.action_gateway_grant,
  public.harness_sender, public.harness_lifecycle, public.google_workspace_connections,
  public.google_workspace_accounts, public.google_workspace_actions,
  public.sammy_version_sources, public.sammy_memory_inputs, public.sammy_member_statements,
  public.sammy_call_requests, public.sammy_title_calls
FROM :"runtime_role";

-- Authentication and profile directories
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public."user", public.session, public.account,
  public.verification, public."rateLimit" TO :"runtime_role";
GRANT SELECT, INSERT ON public.memberships TO :"runtime_role";
GRANT SELECT, UPDATE (time_zone, allow_web, allow_images, allow_workspace)
  ON public.households TO :"runtime_role";
GRANT SELECT, INSERT, DELETE, UPDATE (
  name, recipient_name, preferred_name, gender_or_pronouns, birthday, color, avatar_preset,
  profile_picture, picture_version, context_revision, memory_enabled, auto_memory_enabled,
  allow_auto_memory, time_zone, weather_units, weather_default_city, use_current_location,
  weather_city, forecast_enabled, space_news_enabled, save_links_enabled, voice_preset,
  voice_speed, conversation_mode, alternate_voice, quiet_start, quiet_end
) ON public.profiles TO :"runtime_role";
GRANT SELECT ON public.profile_links, public.history_revisions TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE (models) ON public.household_model_settings TO :"runtime_role";
GRANT SELECT, INSERT ON public.profile_usage_events TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON public.household_billing TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_admin_of(uuid), public.sammy_household_models(),
  public.sammy_quiet_now(uuid), public.sammy_quiet_window(), public.sammy_alert_zone(),
  public.sammy_due_billing_connections() TO :"runtime_role";

-- Conversations and review. Only the assessment can change on a review record.
GRANT SELECT, INSERT, DELETE, UPDATE (
  project_title, chat_title, family_display_title, pinned, archived, sidebar_read_at
) ON public.conversations TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.turns, public.browser_turn_jobs TO :"runtime_role";
GRANT SELECT, INSERT ON public.project_reviews TO :"runtime_role";
GRANT SELECT, INSERT (id, profile_id, turn_id, message_id, source, verdict, category, detail),
  UPDATE (assessment) ON public.reply_reviews TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_due_browser_turns(), public.sammy_due_browser_turns(boolean),
  public.sammy_due_browser_turns(boolean, boolean), public.sammy_due_browser_turns(integer),
  public.sammy_review_access(uuid, uuid, uuid, timestamptz), public.sammy_expire_reply_reviews()
  TO :"runtime_role";

-- Memory, files and saved creations. Keep publication decisions read-only.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.approved_facts, public.family_memories,
  public.family_items TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON public.saved_items, public.media_upload_cleanup TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE (
  hidden_from_saved, family_display_name, favorite, preview_small, preview_large, game_ram, game_save_revision
) ON public.chat_files TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE (copy_operation, copied_from, request_id)
  ON public.saved_versions TO :"runtime_role";
GRANT SELECT ON public.sammy_version_sources, public.sammy_memory_inputs,
  public.sammy_member_statements TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_claim_image(), public.sammy_claim_image(boolean),
  public.sammy_claim_image(boolean, integer), public.sammy_has_images(uuid),
  public.sammy_delete_project_version(uuid), public.sammy_claim_media_cleanup(),
  public.sammy_finish_media_cleanup(text, uuid), public.sammy_due_memory(boolean) TO :"runtime_role";

-- Device pairing, speech and calls
GRANT SELECT, INSERT, UPDATE ON public.voice_attempts, public.voice_bindings,
  public.device_pairings, public.device_pairing_limits TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE (
  ended_at, end_reason, lease_until, title_state, title_due, title_attempt, display_title
) ON public.device_calls TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE (
  body, state, member_display, reply_request_id, reply_approved, memory_done, memory_due, memory_attempt
) ON public.device_call_messages TO :"runtime_role";
GRANT SELECT ON public.sammy_call_requests, public.sammy_title_calls TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_device_profile(bytea), public.sammy_expire_pairings(),
  public.sammy_expire_device_calls(), public.sammy_call_request_key(uuid, uuid, boolean),
  public.sammy_due_call_title() TO :"runtime_role";

-- Project workers and optional connections
GRANT SELECT, INSERT, UPDATE ON public.profile_agents TO :"runtime_role";
GRANT SELECT, UPDATE ON public.workspace_grant, public.action_gateway_grant TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_jobs, public.managed_sessions,
  public.managed_runs, public.google_workspace_connections, public.google_workspace_actions,
  public.google_workspace_accounts TO :"runtime_role";
GRANT SELECT, UPDATE, DELETE ON public.managed_session_cleanup TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.sammy_expire_google_workspace_actions(),
  public.sammy_pending_google_approvals() TO :"runtime_role";
