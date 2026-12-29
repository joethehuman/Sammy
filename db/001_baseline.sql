-- Sammy application schema for an empty PostgreSQL 15+ database.
-- Run through scripts/migrate.ts or scripts/setup.ts. Better Auth creates its
-- tables first, including public."user". The migration runner records this file
-- and applies the runtime grants separately, in the same transaction as the DDL.
-- Add a new numbered migration for changes to a released schema.

-- Stable request IDs
-- ------------------
-- This immutable helper is used by stored generated columns in device_call_messages.

CREATE FUNCTION public.sammy_call_request_key(call_id uuid, message_id uuid, selection boolean DEFAULT false)
    RETURNS uuid
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT (substr(h,1,12)||'5'||substr(h,14,3)||'8'||substr(h,18,15))::uuid
  FROM (SELECT encode(sha256(convert_to(call_id::text,'UTF8')||decode('00','hex')
    ||convert_to(message_id::text,'UTF8')||CASE WHEN selection THEN decode('0073656c656374696f6e','hex')
      ELSE ''::bytea END),'hex') AS h) k
$$;

-- Households, profiles and billing
-- --------------------------------

CREATE TABLE public.households (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    time_zone text DEFAULT 'America/Los_Angeles' NOT NULL,
    usage_started_at timestamptz DEFAULT now() NOT NULL,
    allow_web boolean DEFAULT true NOT NULL,
    allow_images boolean DEFAULT true NOT NULL,
    allow_workspace boolean DEFAULT true NOT NULL,
    CONSTRAINT households_id_allow_web_allow_images_allow_workspace_key UNIQUE (id, allow_web, allow_images,
        allow_workspace),
    CONSTRAINT households_pkey PRIMARY KEY (id)
);

CREATE TABLE public.memberships (
    household_id uuid NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    profile_id uuid,
    CONSTRAINT memberships_check CHECK (
        role = 'owner' AND profile_id IS NULL OR role = 'member' AND profile_id IS NOT NULL
    ),
    CONSTRAINT memberships_pkey PRIMARY KEY (household_id, user_id),
    CONSTRAINT memberships_profile_id_key UNIQUE (profile_id),
    CONSTRAINT memberships_user_id_key UNIQUE (user_id)
);

CREATE TABLE public.profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    household_id uuid NOT NULL,
    name text NOT NULL,
    context_revision integer DEFAULT 0 NOT NULL,
    memory_enabled boolean DEFAULT true NOT NULL,
    time_zone text DEFAULT 'America/Los_Angeles' NOT NULL,
    weather_units text DEFAULT 'imperial' NOT NULL,
    forecast_enabled boolean DEFAULT false NOT NULL,
    space_news_enabled boolean DEFAULT false NOT NULL,
    voice_preset text DEFAULT 'balanced' NOT NULL,
    avatar_preset text DEFAULT 'reef-blue' NOT NULL,
    auto_memory_enabled boolean DEFAULT false NOT NULL,
    save_links_enabled boolean DEFAULT false NOT NULL,
    weather_city text,
    color text DEFAULT '#31766d' NOT NULL,
    voice_speed smallint DEFAULT 100 NOT NULL,
    recipient_name varchar(15),
    profile_slug text,
    conversation_mode text DEFAULT 'managed' NOT NULL,
    alternate_voice text DEFAULT 'balanced' NOT NULL,
    quiet_start time(0),
    quiet_end time(0),
    allow_web boolean DEFAULT true NOT NULL,
    allow_images boolean DEFAULT true NOT NULL,
    allow_auto_memory boolean DEFAULT true NOT NULL,
    create_request_id uuid,
    weather_default_city jsonb,
    use_current_location boolean DEFAULT false NOT NULL,
    allow_workspace boolean DEFAULT true NOT NULL,
    profile_picture bytea,
    picture_version uuid,
    automatic_memory_after timestamptz DEFAULT now() NOT NULL,
    memory_revision bigint DEFAULT 0 NOT NULL,
    memory_edited_at timestamptz DEFAULT '-infinity'::timestamptz NOT NULL,
    preferred_name text,
    gender_or_pronouns text,
    birthday date,
    CONSTRAINT profiles_alternate_voice_check CHECK (
        alternate_voice IN ('balanced', 'feminine', 'masculine', 'am_puck', 'am_onyx', 'af_bella', 'af_nova')
    ),
    CONSTRAINT profiles_avatar_preset_check CHECK (
        avatar_preset IN ('reef-blue', 'reef-green', 'reef-pink', 'reef-robot', 'reef-punk', 'reef-x-ray',
        'reef-pony')
    ),
    CONSTRAINT profiles_check CHECK ((picture_version IS NULL) = (profile_picture IS NULL)),
    CONSTRAINT profiles_color_check CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),
    CONSTRAINT profiles_conversation_mode_check CHECK (conversation_mode = 'managed'),
    CONSTRAINT profiles_gender_or_pronouns_check CHECK (
        length(gender_or_pronouns) >= 1 AND length(gender_or_pronouns) <= 32
        AND gender_or_pronouns = btrim(gender_or_pronouns)
        AND gender_or_pronouns !~ '[[:cntrl:]]'
    ),
    CONSTRAINT profiles_name_check CHECK (length(name) >= 1 AND length(name) <= 32),
    CONSTRAINT profiles_preferred_name_check CHECK (
        length(preferred_name) >= 1 AND length(preferred_name) <= 32
        AND preferred_name = btrim(preferred_name)
        AND preferred_name !~ '[[:cntrl:]]'
    ),
    CONSTRAINT profiles_profile_picture_check CHECK (
        octet_length(profile_picture) >= 1 AND octet_length(profile_picture) <= 131072
    ),
    CONSTRAINT profiles_voice_preset_check CHECK (
        voice_preset IN ('balanced', 'feminine', 'masculine', 'am_puck', 'am_onyx', 'af_bella', 'af_nova')
    ),
    CONSTRAINT profiles_voice_speed_check CHECK (voice_speed >= 75 AND voice_speed <= 125),
    CONSTRAINT profiles_weather_city_check CHECK (
        weather_city IN ('san-francisco', 'san-jose', 'los-angeles', 'seattle', 'denver', 'new-york')
    ),
    CONSTRAINT profiles_weather_default_city_check CHECK (
        jsonb_typeof(weather_default_city) = 'object'
        AND weather_default_city ?& ARRAY['label', 'latitude', 'longitude']
    ),
    CONSTRAINT profiles_weather_units_check CHECK (weather_units IN ('imperial', 'metric')),
    CONSTRAINT quiet_hours_valid CHECK (
        quiet_start IS NULL AND quiet_end IS NULL OR quiet_start IS NOT NULL
        AND quiet_end IS NOT NULL AND quiet_start <> quiet_end
    ),
    CONSTRAINT profiles_household_id_create_request_id_key UNIQUE (household_id, create_request_id),
    CONSTRAINT profiles_household_id_id_key UNIQUE (household_id, id),
    CONSTRAINT profiles_household_id_name_key UNIQUE (household_id, name),
    CONSTRAINT profiles_pkey PRIMARY KEY (id),
    CONSTRAINT profiles_profile_slug_key UNIQUE (profile_slug)
);

CREATE TABLE public.profile_links (
    slug text NOT NULL,
    profile_id uuid NOT NULL,
    CONSTRAINT profile_links_pkey PRIMARY KEY (slug)
);

CREATE INDEX profile_links_profile
    ON public.profile_links (profile_id);

CREATE TABLE public.household_model_settings (
    household_id uuid NOT NULL,
    models jsonb NOT NULL,
    CONSTRAINT household_model_settings_models_check CHECK (jsonb_typeof(models) = 'object'),
    CONSTRAINT household_model_settings_pkey PRIMARY KEY (household_id)
);

CREATE TABLE public.household_billing (
    household_id uuid NOT NULL,
    provider text NOT NULL,
    daily jsonb DEFAULT '{}'::jsonb NOT NULL,
    last_attempt timestamptz DEFAULT now() NOT NULL,
    last_success timestamptz,
    failed boolean DEFAULT false NOT NULL,
    billing_target text,
    billing_scope text,
    sealed_key bytea,
    CONSTRAINT billing_connection_valid CHECK (
        sealed_key IS NULL AND billing_target IS NULL
        AND billing_scope IS NULL OR sealed_key IS NOT NULL
        AND billing_target IS NOT NULL AND (billing_scope IS NOT NULL) = (provider = 'digitalocean')
    ),
    CONSTRAINT household_billing_provider_check CHECK (provider IN ('openai', 'digitalocean')),
    CONSTRAINT household_billing_pkey PRIMARY KEY (household_id, provider)
);

CREATE TABLE public.profile_usage_events (
    profile_id uuid NOT NULL,
    kind text NOT NULL,
    event_id text NOT NULL,
    occurred_at timestamptz DEFAULT now() NOT NULL,
    amount_ms integer,
    provider text,
    model text,
    units jsonb,
    estimated_usd numeric(18,9),
    CONSTRAINT profile_usage_events_amount_ms_check CHECK (amount_ms >= 0),
    CONSTRAINT profile_usage_events_estimated_usd_check CHECK (estimated_usd >= 0::numeric),
    CONSTRAINT profile_usage_events_kind_check CHECK (kind IN ('image', 'voice', 'provider')),
    CONSTRAINT profile_usage_events_provider_check CHECK (provider IN ('openai', 'digitalocean')),
    CONSTRAINT profile_usage_events_pkey PRIMARY KEY (profile_id, kind, event_id)
);

CREATE INDEX profile_usage_by_date
    ON public.profile_usage_events (profile_id, occurred_at);

CREATE TABLE public.history_revisions (
    profile_id uuid NOT NULL,
    scope_key text NOT NULL,
    revision bigint NOT NULL,
    CONSTRAINT history_revisions_pkey PRIMARY KEY (profile_id, scope_key)
);

-- Conversations and review
-- ------------------------

CREATE TABLE public.conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    is_main boolean DEFAULT false NOT NULL,
    project_title text,
    chat_title text,
    pinned boolean DEFAULT false NOT NULL,
    archived boolean DEFAULT false NOT NULL,
    family_display_title text,
    private_google_title boolean DEFAULT false NOT NULL,
    sidebar_read_at timestamptz DEFAULT '-infinity'::timestamptz NOT NULL,
    CONSTRAINT conversations_chat_title_check CHECK (length(chat_title) >= 1 AND length(chat_title) <= 80),
    CONSTRAINT conversations_check CHECK (NOT (pinned AND archived)),
    CONSTRAINT conversations_check1 CHECK (NOT is_main OR NOT pinned AND NOT archived),
    CONSTRAINT conversations_project_title_check CHECK (
        length(project_title) >= 1 AND length(project_title) <= 80
    ),
    CONSTRAINT conversations_pkey PRIMARY KEY (id),
    CONSTRAINT conversations_profile_id_id_key UNIQUE (profile_id, id)
);

CREATE UNIQUE INDEX conversations_one_main
    ON public.conversations (profile_id)
    WHERE is_main;

CREATE TABLE public.turns (
    id uuid NOT NULL,
    profile_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    context_revision integer NOT NULL,
    question text NOT NULL,
    answer text,
    status text NOT NULL,
    session_id text,
    provider_run_id text,
    deadline timestamptz DEFAULT (now() + '00:00:50'::interval) NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    voice_attempt_id uuid,
    source_id text,
    guest_ready_at timestamptz,
    context_at timestamptz,
    answered_at timestamptz,
    input_sent_at timestamptz,
    speaker_name text,
    tool_sources jsonb DEFAULT '[]'::jsonb NOT NULL,
    research_calls smallint DEFAULT 0 NOT NULL,
    weather_lat real,
    weather_lon real,
    device_alerts boolean DEFAULT false NOT NULL,
    weather_place text,
    location_ticket uuid,
    location_state text,
    location_until timestamptz,
    workspace_turn boolean DEFAULT false NOT NULL,
    origin_turn_id uuid,
    project_result_for uuid,
    requested_output text,
    project_failed_at timestamptz,
    failed_project_title text,
    retry_request_id uuid,
    project_input_turn_id uuid,
    note_item_id uuid,
    steers_turn_id uuid,
    project_reserved_usd numeric DEFAULT 0 NOT NULL,
    tool_outcomes jsonb DEFAULT '[]'::jsonb NOT NULL,
    project_checkpoint bytea,
    checkpoint_web boolean,
    checkpoint_images boolean,
    project_sources jsonb,
    family_display_question text,
    family_display_answer text,
    project_brief text,
    project_retry_of uuid,
    project_retry_material jsonb,
    project_failure text,
    project_phase text,
    project_progress_at timestamptz,
    project_step integer,
    project_execution_trace jsonb DEFAULT '[]'::jsonb NOT NULL,
    project_waiting_for_input boolean DEFAULT false NOT NULL,
    google_member_id text,
    private_google boolean DEFAULT false NOT NULL,
    project_checkpoint_status text,
    model_settings jsonb,
    voice_note boolean DEFAULT false NOT NULL,
    reply_preview text,
    reply_withdrawn_at timestamptz,
    project_game_draft boolean DEFAULT false NOT NULL,
    asset_ref text,
    asset_root text,
    retained_asset_revision integer,
    deleted_game_release boolean DEFAULT false NOT NULL,
    memory_done boolean DEFAULT false NOT NULL,
    memory_due timestamptz,
    memory_attempt integer DEFAULT 0 NOT NULL,
    memory_request jsonb,
    memory_excluded boolean DEFAULT false NOT NULL,
    browser_steer_ids uuid[],
    project_discussion_for uuid,
    project_answer_to uuid,
    browser_message_offsets integer[],
    version_copy boolean DEFAULT false NOT NULL,
    separate_file boolean DEFAULT false NOT NULL,
    CONSTRAINT asset_revision_has_source CHECK (asset_root IS NULL OR asset_ref IS NOT NULL),
    CONSTRAINT project_message_kind CHECK (
        num_nonnulls(project_discussion_for, project_answer_to, steers_turn_id) <= 1
    ),
    CONSTRAINT turns_asset_ref_check CHECK (asset_ref ~ '^(media|file):[a-f0-9-]{36}$'),
    CONSTRAINT turns_asset_root_check CHECK (asset_root ~ '^(media|file):[a-f0-9-]{36}$'),
    CONSTRAINT turns_check CHECK ((status = 'complete') = (answer IS NOT NULL)),
    CONSTRAINT turns_check1 CHECK (voice_attempt_id = id),
    CONSTRAINT turns_location_state_check CHECK (location_state IN ('ready', 'requested', 'finished')),
    CONSTRAINT turns_model_settings_check CHECK (
        model_settings IS NULL OR jsonb_typeof(model_settings) = 'object'
    ),
    CONSTRAINT turns_project_brief_check CHECK (
        length(project_brief) >= 1 AND length(project_brief) <= 2000
    ),
    CONSTRAINT turns_project_checkpoint_check CHECK (octet_length(project_checkpoint) <= 12713984),
    CONSTRAINT turns_project_checkpoint_status_check CHECK (
        project_checkpoint_status IN ('complete', 'partial', 'unavailable')
    ),
    CONSTRAINT turns_project_execution_trace_check CHECK (
        jsonb_typeof(project_execution_trace) = 'array' AND jsonb_array_length(project_execution_trace) <= 96
    ),
    CONSTRAINT turns_project_reserved_usd_check CHECK (project_reserved_usd >= 0::numeric),
    CONSTRAINT turns_requested_output_check CHECK (
        requested_output IN ('file', 'xlsx', 'csv', 'tsv', 'txt', 'md', 'json', 'png', 'pdf', 'code', 'gbc')
    ),
    CONSTRAINT turns_source_id_check CHECK (length(source_id) >= 1 AND length(source_id) <= 64),
    CONSTRAINT turns_status_check CHECK (
        status IN ('pending', 'running', 'complete', 'failed', 'cancelled')
    ),
    CONSTRAINT turns_origin_turn_id_key UNIQUE (origin_turn_id),
    CONSTRAINT turns_pkey PRIMARY KEY (id),
    CONSTRAINT turns_profile_id_id_key UNIQUE (profile_id, id),
    CONSTRAINT turns_project_result_for_key UNIQUE (project_result_for),
    CONSTRAINT turns_voice_attempt_id_key UNIQUE (voice_attempt_id)
);

CREATE INDEX browser_steer_receipts
    ON public.turns USING gin (browser_steer_ids)
    WHERE (browser_steer_ids IS NOT NULL);
CREATE INDEX memory_explicit_due
    ON public.turns (created_at)
    WHERE (memory_request IS NOT NULL);
CREATE INDEX memory_turn_due
    ON public.turns (profile_id, created_at)
    WHERE ((NOT memory_done) AND (status = 'complete') AND (origin_turn_id IS NULL) AND (NOT private_google));
CREATE UNIQUE INDEX one_active_project_job
    ON public.turns (profile_id, conversation_id)
    WHERE ((origin_turn_id IS NOT NULL) AND (status = ANY (ARRAY['pending', 'running'])));
CREATE UNIQUE INDEX one_active_turn_per_profile
    ON public.turns (profile_id)
    WHERE ((origin_turn_id IS NULL) AND (status = ANY (ARRAY['pending', 'running'])));
CREATE INDEX project_checkpoint_by_thread
    ON public.turns (profile_id, conversation_id, context_revision)
    WHERE (project_checkpoint IS NOT NULL);
CREATE INDEX turns_asset_versions
    ON public.turns (profile_id, asset_root)
    WHERE (asset_root IS NOT NULL);
CREATE INDEX turns_conversation_timeline
    ON public.turns (profile_id, conversation_id, created_at DESC, id DESC);
CREATE INDEX turns_steering
    ON public.turns (steers_turn_id, created_at, id)
    WHERE (steers_turn_id IS NOT NULL);

CREATE TABLE public.browser_turn_jobs (
    turn_id uuid NOT NULL,
    profile_id uuid NOT NULL,
    due timestamptz DEFAULT clock_timestamp() NOT NULL,
    claim_token uuid,
    context text,
    progress jsonb,
    prompts jsonb DEFAULT '{}'::jsonb NOT NULL,
    reads jsonb DEFAULT '{}'::jsonb NOT NULL,
    reviews jsonb DEFAULT '{}'::jsonb NOT NULL,
    asset_tools boolean DEFAULT false NOT NULL,
    saved_followup boolean DEFAULT false NOT NULL,
    worker_version smallint DEFAULT 1 NOT NULL,
    CONSTRAINT browser_turn_jobs_pkey PRIMARY KEY (turn_id)
);

CREATE INDEX browser_turn_jobs_due
    ON public.browser_turn_jobs (due, turn_id);

CREATE TABLE public.project_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    step integer NOT NULL,
    created_at timestamptz DEFAULT clock_timestamp() NOT NULL,
    receipt bytea NOT NULL,
    reviewer text,
    verdict text NOT NULL,
    submission text,
    filename text,
    content bytea,
    CONSTRAINT project_reviews_check CHECK ((filename IS NULL) = (content IS NULL)),
    CONSTRAINT project_reviews_check1 CHECK (verdict <> 'DECLINE' OR submission IS NULL AND content IS NULL),
    CONSTRAINT project_reviews_content_check CHECK (octet_length(content) <= 6291456),
    CONSTRAINT project_reviews_step_check CHECK (step > 0),
    CONSTRAINT project_reviews_pkey PRIMARY KEY (id),
    CONSTRAINT project_reviews_turn_id_step_receipt_key UNIQUE (turn_id, step, receipt)
);

CREATE INDEX project_reviews_profile_date
    ON public.project_reviews (profile_id, created_at DESC);

CREATE TABLE public.reply_reviews (
    id uuid NOT NULL,
    profile_id uuid NOT NULL,
    turn_id uuid,
    message_id uuid,
    created_at timestamptz DEFAULT clock_timestamp() NOT NULL,
    source text NOT NULL,
    verdict text NOT NULL,
    category text NOT NULL,
    assessment text,
    detail bytea,
    CONSTRAINT reply_reviews_assessment_check CHECK (assessment IN ('correct', 'allow', 'rephrase')),
    CONSTRAINT reply_reviews_category_check CHECK (
        category IN ('intensity', 'graphic', 'dangerous', 'sexual', 'abuse', 'slur', 'profanity', 'invalid',
        'unspecified')
    ),
    CONSTRAINT reply_reviews_check CHECK (
        num_nonnulls(turn_id, message_id) = 1 AND id = COALESCE(turn_id, message_id)
    ),
    CONSTRAINT reply_reviews_check1 CHECK (
        (source IN ('web', 'note', 'delegation', 'call')) AND (source = 'call') = (message_id IS NOT NULL)
    ),
    CONSTRAINT reply_reviews_detail_check CHECK (
        octet_length(detail) >= 29 AND octet_length(detail) <= 524288
    ),
    CONSTRAINT reply_reviews_verdict_check CHECK (verdict IN ('declined', 'rephrase')),
    CONSTRAINT reply_reviews_pkey PRIMARY KEY (id)
);

CREATE INDEX reply_reviews_expiration
    ON public.reply_reviews (created_at);
CREATE INDEX reply_reviews_message
    ON public.reply_reviews (message_id)
    WHERE (message_id IS NOT NULL);
CREATE INDEX reply_reviews_profile_date
    ON public.reply_reviews (profile_id, created_at DESC, id DESC);

CREATE TABLE public.reply_review_totals (
    month date NOT NULL,
    verdict text NOT NULL,
    assessment text NOT NULL,
    total bigint NOT NULL,
    CONSTRAINT reply_review_totals_pkey PRIMARY KEY (month, verdict, assessment)
);

-- Memory, files and saved creations
-- ---------------------------------

CREATE TABLE public.approved_facts (
    profile_id uuid NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    approved_by text,
    approved_at timestamptz DEFAULT now() NOT NULL,
    source text DEFAULT 'owner' NOT NULL,
    CONSTRAINT approved_facts_preference_check CHECK (
        key = 'favorite_color' AND (value IN ('blue', 'green', 'orange', 'pink', 'purple', 'red', 'yellow',
        'black', 'white', 'teal', 'turquoise', 'brown', 'gray', 'gold', 'silver', 'rainbow'))
        OR key = 'favorite_animal' AND (value IN ('cat', 'dog', 'shark', 'dolphin', 'otter', 'turtle',
        'whale', 'penguin', 'panda', 'tiger', 'lion', 'rabbit', 'fox', 'owl', 'horse', 'dinosaur', 'octopus',
        'giraffe', 'elephant', 'axolotl')) OR key = 'favorite_planet'
        AND (value IN ('mercury', 'venus', 'earth', 'mars', 'jupiter', 'saturn', 'uranus', 'neptune'))
        OR key = 'liked_activity' AND (value IN ('drawing', 'reading', 'swimming', 'dancing', 'singing',
        'painting', 'biking', 'soccer', 'baseball', 'basketball', 'skating', 'hiking', 'building', 'chess',
        'stargazing'))
    ),
    CONSTRAINT approved_facts_provenance_check CHECK (
        source = 'owner' AND approved_by IS NOT NULL
        OR (source IN ('explicit', 'automatic')) AND approved_by IS NULL
    ),
    CONSTRAINT approved_facts_pkey PRIMARY KEY (profile_id, key)
);

CREATE TABLE public.family_memories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    legacy_key text,
    text text NOT NULL,
    source text NOT NULL,
    updated_at timestamptz DEFAULT now() NOT NULL,
    private_google boolean DEFAULT false NOT NULL,
    topic text DEFAULT 'about' NOT NULL,
    terms text DEFAULT '' NOT NULL,
    evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    confirmed_at timestamptz,
    search_document tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, ((text || ' ') || terms)))
        STORED,
    CONSTRAINT family_memories_evidence_check CHECK (
        jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 6
    ),
    CONSTRAINT family_memories_source_check CHECK (source IN ('explicit', 'automatic', 'edited')),
    CONSTRAINT family_memories_terms_check CHECK (length(terms) <= 160),
    CONSTRAINT family_memories_text_check CHECK (length(text) >= 1 AND length(text) <= 400),
    CONSTRAINT family_memories_topic_check CHECK (topic IN ('people', 'interests', 'help', 'about')),
    CONSTRAINT family_memories_pkey PRIMARY KEY (id),
    CONSTRAINT family_memories_profile_id_text_key UNIQUE (profile_id, text)
);

CREATE INDEX memory_topic_recent
    ON public.family_memories (profile_id, topic, updated_at DESC, id)
    WHERE (NOT private_google);

CREATE TABLE public.saved_items (
    profile_id uuid NOT NULL,
    source_id text NOT NULL,
    saved_at timestamptz DEFAULT now() NOT NULL,
    news_title text,
    news_url text,
    news_topic text,
    news_published_at timestamptz,
    CONSTRAINT saved_items_news_metadata_check CHECK (
        ((source_id !~ '^[a-f0-9]{64}$') AND (news_title IS NULL)
        AND (news_url IS NULL) AND (news_topic IS NULL)
        AND (news_published_at IS NULL)) OR ((source_id ~ '^[a-f0-9]{64}$')
        AND (news_title IS NOT NULL) AND (news_url IS NOT NULL)
        AND (news_topic IS NOT NULL) AND (news_published_at IS NOT NULL)
        AND ((length(news_title) >= 1) AND (length(news_title) <= 180))
        AND (length(news_url) <= 512) AND (news_url ~~ 'https://www.nasa.gov/%')
        AND (news_topic = ANY (ARRAY['Artemis', 'Space Station'])))
    ),
    CONSTRAINT saved_items_source_id_check CHECK (length(source_id) >= 1 AND length(source_id) <= 64),
    CONSTRAINT saved_items_pkey PRIMARY KEY (profile_id, source_id)
);

CREATE TABLE public.family_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    legacy_source_id text,
    kind text NOT NULL,
    title text NOT NULL,
    description text,
    body text,
    url text,
    origin text,
    source_url text,
    status text DEFAULT 'ready' NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    job_input text,
    lease_until timestamptz,
    lease_token uuid,
    attempts integer DEFAULT 0 NOT NULL,
    note_source_turn_id uuid,
    private_google boolean DEFAULT false NOT NULL,
    media_generation_started boolean DEFAULT false NOT NULL,
    media_draft bytea,
    media_draft_description text,
    media_draft_source text,
    media_reviewed boolean DEFAULT false NOT NULL,
    media_object_key text,
    favorite boolean DEFAULT false NOT NULL,
    preview_small bytea,
    preview_large bytea,
    edit_request jsonb,
    pdf_illustration bytea,
    worker_version smallint DEFAULT 1 NOT NULL,
    media_failure text,
    version_root text,
    version_parent text,
    CONSTRAINT family_items_check CHECK (
        pdf_illustration IS NULL OR kind = 'pdf' AND octet_length(pdf_illustration) <= 6291456
    ),
    CONSTRAINT family_items_kind_check CHECK (kind IN ('note', 'link', 'image', 'pdf')),
    CONSTRAINT family_items_media_draft_check CHECK (octet_length(media_draft) <= 6291456),
    CONSTRAINT family_items_media_failure_check CHECK (
        media_failure IN ('rejected', 'policy', 'unconfirmed', 'access', 'review', 'disabled', 'failed',
        'cancelled')
    ),
    CONSTRAINT family_items_origin_check CHECK (origin IN ('web', 'generated')),
    CONSTRAINT family_items_preview_large_check CHECK (octet_length(preview_large) <= 2097152),
    CONSTRAINT family_items_preview_small_check CHECK (octet_length(preview_small) <= 262144),
    CONSTRAINT family_items_status_check CHECK (status IN ('pending', 'ready', 'failed', 'deleting')),
    CONSTRAINT family_items_title_check CHECK (length(title) >= 1 AND length(title) <= 180),
    CONSTRAINT family_items_pkey PRIMARY KEY (id)
);

CREATE INDEX family_images_due
    ON public.family_items (created_at)
    WHERE (status = ANY (ARRAY['pending', 'deleting']));
CREATE INDEX family_items_profile_time
    ON public.family_items (profile_id, created_at DESC);
CREATE UNIQUE INDEX family_links_url
    ON public.family_items (profile_id, url)
    WHERE (kind = 'link');
CREATE INDEX family_note_sources
    ON public.family_items (profile_id, note_source_turn_id)
    WHERE (note_source_turn_id IS NOT NULL);

CREATE TABLE public.chat_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    name text NOT NULL,
    "position" smallint DEFAULT 0 NOT NULL,
    output boolean DEFAULT false NOT NULL,
    content bytea NOT NULL,
    hidden_from_saved boolean DEFAULT false NOT NULL,
    family_display_name text,
    family_preview_approved boolean DEFAULT false NOT NULL,
    family_preview_review text,
    reviewed_pdf_text jsonb,
    favorite boolean DEFAULT false NOT NULL,
    preview_small bytea,
    preview_large bytea,
    game_ram bytea,
    game_save_revision integer DEFAULT 0 NOT NULL,
    CONSTRAINT chat_files_check CHECK (
        reviewed_pdf_text IS NULL OR output AND name ~* '[.]pdf$'
        AND jsonb_typeof(reviewed_pdf_text) = 'object'
        AND octet_length(reviewed_pdf_text::text) <= 194000
    ),
    CONSTRAINT chat_files_content_check CHECK (
        octet_length(content) >= 1 AND octet_length(content) <= 6291456
    ),
    CONSTRAINT chat_files_family_preview_review_check CHECK (
        family_preview_review IN ('allowed', 'declined')
    ),
    CONSTRAINT chat_files_name_check CHECK (length(name) >= 1 AND length(name) <= 140),
    CONSTRAINT chat_files_position_check CHECK ("position" >= 0 AND "position" <= 3),
    CONSTRAINT chat_files_preview_large_check CHECK (octet_length(preview_large) <= 2097152),
    CONSTRAINT chat_files_preview_small_check CHECK (octet_length(preview_small) <= 262144),
    CONSTRAINT game_save_valid CHECK (
        ((game_save_revision = 0) AND (game_ram IS NULL))
        OR ((game_save_revision > 0) AND (game_ram IS NOT NULL)
        AND ((octet_length(game_ram) >= 1) AND (octet_length(game_ram) <= 131072))
        AND output AND (name ~* '[.]gbc?$'))
    ),
    CONSTRAINT chat_files_pkey PRIMARY KEY (id)
);

CREATE INDEX chat_files_game_outputs
    ON public.chat_files (profile_id, turn_id)
    WHERE (output AND family_preview_approved AND (name ~* '[.]gbc?$'));
CREATE INDEX chat_files_turn
    ON public.chat_files (turn_id);

CREATE TABLE public.saved_versions (
    profile_id uuid NOT NULL,
    ref text NOT NULL,
    series text NOT NULL,
    number integer NOT NULL,
    parent text,
    copy_operation text,
    copied_from text,
    request_id uuid,
    CONSTRAINT saved_versions_copy_operation_check CHECK (copy_operation IN ('fork', 'restore')),
    CONSTRAINT saved_versions_number_check CHECK (number > 0),
    CONSTRAINT saved_versions_pkey PRIMARY KEY (profile_id, ref),
    CONSTRAINT saved_versions_profile_id_request_id_key UNIQUE (profile_id, request_id),
    CONSTRAINT saved_versions_profile_id_series_number_key UNIQUE (profile_id, series, number)
);

CREATE TABLE public.media_upload_cleanup (
    profile_id uuid NOT NULL,
    object_key text NOT NULL,
    cleanup_after timestamptz DEFAULT (now() + '00:05:00'::interval) NOT NULL,
    cleanup_claim uuid,
    CONSTRAINT media_upload_cleanup_check CHECK (
        "left"(object_key, 43) = (('sammy/' || profile_id::text) || '/')
    ),
    CONSTRAINT media_upload_cleanup_pkey PRIMARY KEY (object_key)
);

CREATE INDEX media_upload_due
    ON public.media_upload_cleanup (cleanup_after);

-- Device pairing, speech and calls
-- --------------------------------

CREATE TABLE public.voice_bindings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    allow_location boolean DEFAULT false NOT NULL,
    twenty_questions jsonb,
    timer_due timestamptz,
    alarm_due timestamptz,
    timer_seconds integer,
    CONSTRAINT voice_bindings_timer_seconds_check CHECK (timer_seconds >= 1 AND timer_seconds <= 86400),
    CONSTRAINT voice_bindings_token_hash_check CHECK (octet_length(token_hash) = 32),
    CONSTRAINT voice_bindings_pkey PRIMARY KEY (id),
    CONSTRAINT voice_bindings_token_hash_key UNIQUE (token_hash)
);

CREATE INDEX voice_bindings_conversation
    ON public.voice_bindings (profile_id, conversation_id);

CREATE TABLE public.device_pairings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code_hash bytea NOT NULL,
    poll_hash bytea NOT NULL,
    created_at timestamptz DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamptz DEFAULT (clock_timestamp() + '00:05:00'::interval) NOT NULL,
    last_pending_poll_at timestamptz,
    profile_id uuid,
    approved_by text,
    binding_id uuid,
    claimed_at timestamptz,
    previous_token_hash bytea,
    allow_location boolean DEFAULT false NOT NULL,
    CONSTRAINT device_pairings_check CHECK ((profile_id IS NULL) = (approved_by IS NULL)),
    CONSTRAINT device_pairings_check1 CHECK ((binding_id IS NULL) = (claimed_at IS NULL)),
    CONSTRAINT device_pairings_check2 CHECK (binding_id IS NULL OR profile_id IS NOT NULL),
    CONSTRAINT device_pairings_code_hash_check CHECK (octet_length(code_hash) = 32),
    CONSTRAINT device_pairings_poll_hash_check CHECK (octet_length(poll_hash) = 32),
    CONSTRAINT device_pairings_binding_id_key UNIQUE (binding_id),
    CONSTRAINT device_pairings_code_hash_key UNIQUE (code_hash),
    CONSTRAINT device_pairings_pkey PRIMARY KEY (id)
);

CREATE TABLE public.device_pairing_limits (
    operation text NOT NULL,
    window_start timestamptz NOT NULL,
    requests integer NOT NULL,
    CONSTRAINT device_pairing_limits_operation_check CHECK (operation IN ('start', 'approve')),
    CONSTRAINT device_pairing_limits_requests_check CHECK (requests > 0),
    CONSTRAINT device_pairing_limits_pkey PRIMARY KEY (operation)
);

CREATE TABLE public.device_calls (
    id uuid NOT NULL,
    profile_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    binding_id uuid NOT NULL,
    context_revision integer NOT NULL,
    started_at timestamptz DEFAULT clock_timestamp() NOT NULL,
    lease_until timestamptz DEFAULT (clock_timestamp() + '00:00:45'::interval) NOT NULL,
    ended_at timestamptz,
    end_reason text,
    title_state text DEFAULT 'waiting' NOT NULL,
    title_due timestamptz,
    title_attempt smallint DEFAULT 0 NOT NULL,
    display_title text,
    CONSTRAINT device_calls_title_attempt_check CHECK (title_attempt >= 0 AND title_attempt <= 2),
    CONSTRAINT device_calls_title_state_check CHECK (
        title_state IN ('legacy', 'waiting', 'naming', 'ready', 'skipped', 'failed', 'invalid')
    ),
    CONSTRAINT published_call_title CHECK (
        ((title_state = 'ready') = (display_title IS NOT NULL))
        AND ((display_title IS NULL) OR ((ended_at IS NOT NULL)
        AND ((length(display_title) >= 1) AND (length(display_title) <= 64))))
    ),
    CONSTRAINT device_calls_pkey PRIMARY KEY (id)
);

CREATE UNIQUE INDEX device_calls_open
    ON public.device_calls (binding_id)
    WHERE (ended_at IS NULL);
CREATE INDEX device_calls_thread
    ON public.device_calls (profile_id, conversation_id, context_revision, started_at DESC);
CREATE INDEX due_call_title
    ON public.device_calls (COALESCE(title_due, ended_at), id)
    WHERE ((ended_at IS NOT NULL) AND (title_state = ANY (ARRAY['waiting', 'naming'])));

CREATE TABLE public.device_call_messages (
    id uuid NOT NULL,
    call_id uuid NOT NULL,
    role text NOT NULL,
    body text NOT NULL,
    member_display text,
    state text NOT NULL,
    created_at timestamptz DEFAULT clock_timestamp() NOT NULL,
    memory_done boolean DEFAULT false NOT NULL,
    memory_due timestamptz,
    memory_attempt integer DEFAULT 0 NOT NULL,
    reply_request_id uuid,
    reply_approved boolean DEFAULT false NOT NULL,
    request_key uuid GENERATED ALWAYS AS (
CASE
    WHEN (role = 'user') THEN public.sammy_call_request_key(call_id, id)
    ELSE NULL::uuid
END) STORED,
    selection_key uuid GENERATED ALWAYS AS (
CASE
    WHEN (role = 'user') THEN public.sammy_call_request_key(call_id, id, true)
    ELSE NULL::uuid
END) STORED,
    CONSTRAINT call_reply_metadata CHECK (
        (role = 'assistant' OR reply_request_id IS NULL)
        AND (NOT reply_approved OR role = 'assistant'
        AND state = 'complete')
    ),
    CONSTRAINT device_call_messages_body_check CHECK (length(body) <= 32000),
    CONSTRAINT device_call_messages_role_check CHECK (role IN ('user', 'assistant')),
    CONSTRAINT device_call_messages_state_check CHECK (
        state IN ('streaming', 'complete', 'interrupted', 'withdrawn')
    ),
    CONSTRAINT device_call_messages_pkey PRIMARY KEY (id)
);

CREATE INDEX call_reply_request
    ON public.device_call_messages (call_id, reply_request_id)
    WHERE (reply_request_id IS NOT NULL);
CREATE INDEX call_request_lookup
    ON public.device_call_messages (request_key)
    WHERE (role = 'user');
CREATE INDEX call_selection_lookup
    ON public.device_call_messages (selection_key)
    WHERE (role = 'user');
CREATE INDEX device_call_messages_call
    ON public.device_call_messages (call_id, created_at, id);
CREATE INDEX memory_speech_due
    ON public.device_call_messages (call_id, created_at)
    WHERE ((NOT memory_done) AND (role = 'user') AND (state = 'complete'));

CREATE TABLE public.voice_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    binding_id uuid NOT NULL,
    client_turn_id uuid NOT NULL,
    context_revision integer NOT NULL,
    state text NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    deadline timestamptz DEFAULT (now() + '00:01:25'::interval) NOT NULL,
    call_message_id uuid,
    call_id uuid,
    CONSTRAINT voice_attempts_state_check CHECK (
        state IN ('transcribing', 'dispatched', 'rejected', 'failed', 'cancelled')
    ),
    CONSTRAINT voice_attempts_binding_id_client_turn_id_key UNIQUE (binding_id, client_turn_id),
    CONSTRAINT voice_attempts_pkey PRIMARY KEY (id)
);

CREATE INDEX legacy_voice_attempts
    ON public.voice_attempts (call_message_id, client_turn_id)
    WHERE (call_id IS NULL);
CREATE INDEX memory_delegation
    ON public.voice_attempts (call_message_id)
    WHERE (call_message_id IS NOT NULL);
CREATE INDEX voice_attempts_binding_time
    ON public.voice_attempts (binding_id, created_at DESC);
CREATE INDEX voice_attempts_call
    ON public.voice_attempts (call_id)
    WHERE (call_id IS NOT NULL);

-- Project execution and tool connections
-- --------------------------------------

CREATE TABLE public.profile_agents (
    profile_id uuid NOT NULL,
    household_id uuid NOT NULL,
    request_id uuid,
    desired text DEFAULT 'active' NOT NULL,
    state text NOT NULL,
    session_id text,
    config_id text,
    owned_config boolean DEFAULT true NOT NULL,
    sealed_secret bytea,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt timestamptz DEFAULT now(),
    purge_media boolean DEFAULT false NOT NULL,
    provider_attempted boolean DEFAULT false NOT NULL,
    failure text,
    alternate_session_id text,
    alternate_config_id text,
    alternate_secret bytea,
    switch_requested boolean DEFAULT false NOT NULL,
    switch_error text,
    verification_id uuid,
    verification_sent_at timestamptz,
    verified_at timestamptz,
    family_used boolean DEFAULT false NOT NULL,
    discard_alternate boolean DEFAULT false NOT NULL,
    CONSTRAINT profile_agents_check CHECK (NOT discard_alternate OR NOT owned_config),
    CONSTRAINT profile_agents_desired_check CHECK (desired IN ('active', 'removed')),
    CONSTRAINT profile_agents_state_check CHECK (
        state IN ('preparing', 'ready', 'attention', 'deleting', 'deleted')
    ),
    CONSTRAINT separate_agent_sessions CHECK (
        alternate_session_id IS DISTINCT FROM session_id OR session_id IS NULL
    ),
    CONSTRAINT profile_agents_household_id_request_id_key UNIQUE (household_id, request_id),
    CONSTRAINT profile_agents_pkey PRIMARY KEY (profile_id),
    CONSTRAINT profile_agents_session_id_key UNIQUE (session_id)
);

CREATE INDEX profile_agents_due
    ON public.profile_agents (next_attempt)
    WHERE (next_attempt IS NOT NULL);

CREATE TABLE public.managed_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    project_turn_id uuid,
    slot uuid NOT NULL,
    context_revision integer NOT NULL,
    config_id uuid NOT NULL,
    remote_id uuid,
    event_cursor text,
    primary_context jsonb,
    project_tool_fingerprint text,
    private_turn_id uuid,
    CONSTRAINT managed_sessions_check CHECK (
        num_nonnulls(project_turn_id, private_turn_id) <= 1
        AND slot = COALESCE(project_turn_id, private_turn_id, conversation_id)
    ),
    CONSTRAINT managed_sessions_pkey PRIMARY KEY (id),
    CONSTRAINT managed_sessions_profile_id_slot_key UNIQUE (profile_id, slot),
    CONSTRAINT managed_sessions_remote_id_key UNIQUE (remote_id)
);

CREATE TABLE public.managed_runs (
    profile_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    step text NOT NULL,
    binding_id uuid NOT NULL,
    prompt_hash text NOT NULL,
    run_id text,
    event_cursor text,
    state text DEFAULT 'sending' NOT NULL,
    reply text,
    prior_context jsonb,
    retry_after timestamptz,
    retry_reason text,
    CONSTRAINT managed_runs_check CHECK (retry_after IS NULL OR state = 'failed'),
    CONSTRAINT managed_runs_retry_reason_check CHECK (
        retry_reason IN ('native_rate_limit', 'native_upstream_http_502', 'native_upstream_http_503',
        'native_upstream_http_504')
    ),
    CONSTRAINT managed_runs_state_check CHECK (state IN ('sending', 'running', 'complete', 'failed')),
    CONSTRAINT managed_runs_step_check CHECK (length(step) >= 1 AND length(step) <= 100),
    CONSTRAINT managed_runs_pkey PRIMARY KEY (turn_id, step)
);

CREATE UNIQUE INDEX managed_one_active_run
    ON public.managed_runs (binding_id)
    WHERE (state = ANY (ARRAY['sending', 'running']));

CREATE TABLE public.managed_session_cleanup (
    id uuid NOT NULL,
    config_id uuid NOT NULL,
    remote_id uuid,
    due timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT managed_session_cleanup_pkey PRIMARY KEY (id)
);

CREATE INDEX managed_cleanup_due
    ON public.managed_session_cleanup (due);

CREATE TABLE public.workspace_jobs (
    turn_id uuid NOT NULL,
    profile_id uuid NOT NULL,
    config_id uuid,
    phase text DEFAULT 'queued' NOT NULL,
    due timestamptz DEFAULT now() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    illustrations jsonb DEFAULT '{}'::jsonb NOT NULL,
    computer_requested boolean DEFAULT true NOT NULL,
    web_requests jsonb DEFAULT '{}'::jsonb NOT NULL,
    continuation jsonb,
    family_action_pending boolean DEFAULT false NOT NULL,
    native_submission jsonb,
    native_private_google boolean DEFAULT false NOT NULL,
    native_google_links jsonb DEFAULT '[]'::jsonb NOT NULL,
    lease_token uuid,
    lease_until timestamptz,
    game_source_turn uuid,
    asset_input boolean DEFAULT false NOT NULL,
    saved_followup boolean DEFAULT false NOT NULL,
    worker_version smallint DEFAULT 1 NOT NULL,
    CONSTRAINT workspace_jobs_phase_check CHECK (phase IN ('queued', 'working', 'cleanup')),
    CONSTRAINT workspace_jobs_pkey PRIMARY KEY (turn_id)
);

CREATE INDEX workspace_due
    ON public.workspace_jobs (due);
CREATE INDEX workspace_lease
    ON public.workspace_jobs (lease_until);

CREATE TABLE public.workspace_grant (
    singleton boolean DEFAULT true NOT NULL,
    sealed bytea NOT NULL,
    CONSTRAINT workspace_grant_singleton_check CHECK (singleton),
    CONSTRAINT workspace_grant_pkey PRIMARY KEY (singleton)
);

CREATE TABLE public.action_gateway_grant (
    singleton boolean NOT NULL,
    sealed bytea NOT NULL,
    CONSTRAINT action_gateway_grant_singleton_check CHECK (singleton),
    CONSTRAINT action_gateway_grant_pkey PRIMARY KEY (singleton)
);

CREATE TABLE public.harness_sender (
    singleton boolean NOT NULL,
    sealed bytea NOT NULL,
    CONSTRAINT harness_sender_singleton_check CHECK (singleton),
    CONSTRAINT harness_sender_pkey PRIMARY KEY (singleton)
);

CREATE TABLE public.harness_lifecycle (
    singleton boolean NOT NULL,
    sealed bytea NOT NULL,
    CONSTRAINT harness_lifecycle_singleton_check CHECK (singleton),
    CONSTRAINT harness_lifecycle_pkey PRIMARY KEY (singleton)
);

CREATE TABLE public.google_workspace_connections (
    profile_id uuid NOT NULL,
    product text NOT NULL,
    member_id text NOT NULL,
    connection_id text NOT NULL,
    endpoint_id text NOT NULL,
    status text NOT NULL,
    CONSTRAINT google_workspace_connections_pkey PRIMARY KEY (profile_id, product)
);

CREATE TABLE public.google_workspace_accounts (
    profile_id uuid NOT NULL,
    member_id text NOT NULL,
    connection_id text NOT NULL,
    subject text NOT NULL,
    email text NOT NULL,
    refresh_credential text NOT NULL,
    scopes text[] NOT NULL,
    services text[] NOT NULL,
    needs_reauth boolean DEFAULT false NOT NULL,
    CONSTRAINT google_workspace_services CHECK (
        cardinality(services) > 0 AND services <@ ARRAY['google-drive', 'google-docs', 'google-sheets',
        'google-slides', 'gmail']
    ),
    CONSTRAINT google_workspace_accounts_connection_id_key UNIQUE (connection_id),
    CONSTRAINT google_workspace_accounts_pkey PRIMARY KEY (profile_id)
);

CREATE TABLE public.google_workspace_actions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    context_revision integer NOT NULL,
    member_id text NOT NULL,
    product text NOT NULL,
    connection_id text NOT NULL,
    tool text NOT NULL,
    arguments jsonb,
    request_key text NOT NULL,
    status text DEFAULT 'pending' NOT NULL,
    result jsonb,
    started_at timestamptz,
    expires_at timestamptz DEFAULT (now() + '1 day'::interval) NOT NULL,
    dispatched_at timestamptz,
    reviewed_by text,
    inline_approval boolean DEFAULT false NOT NULL,
    draft_reviewed boolean DEFAULT false NOT NULL,
    CONSTRAINT google_workspace_actions_status_check CHECK (
        status IN ('pending', 'running', 'complete', 'failed', 'unknown', 'declined')
    ),
    CONSTRAINT google_workspace_actions_pkey PRIMARY KEY (id),
    CONSTRAINT google_workspace_actions_turn_id_request_key_key UNIQUE (turn_id, request_key)
);

CREATE INDEX google_approvals_pending
    ON public.google_workspace_actions (expires_at)
    WHERE (inline_approval AND (status = 'pending'));
CREATE INDEX google_workspace_actions_conversation
    ON public.google_workspace_actions (profile_id, conversation_id);
CREATE INDEX google_workspace_actions_expiry
    ON public.google_workspace_actions (expires_at);

-- Relationships
-- -------------
-- Composite keys keep child rows in their parent profile, conversation or household.

ALTER TABLE public.memberships
    ADD CONSTRAINT memberships_household_id_fkey
    FOREIGN KEY (household_id)
        REFERENCES public.households(id) ON DELETE CASCADE;
ALTER TABLE public.memberships
    ADD CONSTRAINT memberships_household_id_profile_id_fkey
    FOREIGN KEY (household_id, profile_id)
        REFERENCES public.profiles(household_id, id) ON DELETE CASCADE;
ALTER TABLE public.memberships
    ADD CONSTRAINT memberships_user_id_fkey
    FOREIGN KEY (user_id)
        REFERENCES public."user"(id) ON DELETE CASCADE;

ALTER TABLE public.profiles
    ADD CONSTRAINT profile_household_tools
    FOREIGN KEY (household_id, allow_web, allow_images, allow_workspace)
        REFERENCES public.households(id, allow_web, allow_images, allow_workspace) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_household_id_fkey
    FOREIGN KEY (household_id)
        REFERENCES public.households(id) ON DELETE CASCADE;

ALTER TABLE public.profile_links
    ADD CONSTRAINT profile_links_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.household_model_settings
    ADD CONSTRAINT household_model_settings_household_id_fkey
    FOREIGN KEY (household_id)
        REFERENCES public.households(id) ON DELETE CASCADE;

ALTER TABLE public.household_billing
    ADD CONSTRAINT household_billing_household_id_fkey
    FOREIGN KEY (household_id)
        REFERENCES public.households(id) ON DELETE CASCADE;

ALTER TABLE public.profile_usage_events
    ADD CONSTRAINT profile_usage_events_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.history_revisions
    ADD CONSTRAINT history_revisions_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.conversations
    ADD CONSTRAINT conversations_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_conversation_id_fkey
    FOREIGN KEY (profile_id, conversation_id)
        REFERENCES public.conversations(profile_id, id) ON DELETE CASCADE;
ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_origin_turn_id_fkey
    FOREIGN KEY (profile_id, origin_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;
ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_project_input_turn_id_fkey
    FOREIGN KEY (profile_id, project_input_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE SET NULL (project_input_turn_id);
ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_project_result_for_fkey
    FOREIGN KEY (profile_id, project_result_for)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;
ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_retry_request_id_fkey
    FOREIGN KEY (profile_id, retry_request_id)
        REFERENCES public.turns(profile_id, id) ON DELETE SET NULL (retry_request_id);
ALTER TABLE public.turns
    ADD CONSTRAINT turns_profile_id_steers_turn_id_fkey
    FOREIGN KEY (profile_id, steers_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE SET NULL (steers_turn_id);
ALTER TABLE public.turns
    ADD CONSTRAINT turns_project_retry_of_fkey
    FOREIGN KEY (project_retry_of)
        REFERENCES public.turns(id) ON DELETE SET NULL;
ALTER TABLE public.turns
    ADD CONSTRAINT turns_voice_attempt_id_fkey
    FOREIGN KEY (voice_attempt_id)
        REFERENCES public.voice_attempts(id) ON DELETE CASCADE;

ALTER TABLE public.browser_turn_jobs
    ADD CONSTRAINT browser_turn_jobs_profile_id_turn_id_fkey
    FOREIGN KEY (profile_id, turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.project_reviews
    ADD CONSTRAINT project_reviews_profile_id_turn_id_fkey
    FOREIGN KEY (profile_id, turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.reply_reviews
    ADD CONSTRAINT reply_reviews_message_id_fkey
    FOREIGN KEY (message_id)
        REFERENCES public.device_call_messages(id) ON DELETE CASCADE;
ALTER TABLE public.reply_reviews
    ADD CONSTRAINT reply_reviews_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;
ALTER TABLE public.reply_reviews
    ADD CONSTRAINT reply_reviews_profile_id_turn_id_fkey
    FOREIGN KEY (profile_id, turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.approved_facts
    ADD CONSTRAINT approved_facts_approved_by_fkey
    FOREIGN KEY (approved_by)
        REFERENCES public."user"(id);
ALTER TABLE public.approved_facts
    ADD CONSTRAINT approved_facts_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.family_memories
    ADD CONSTRAINT family_memories_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.saved_items
    ADD CONSTRAINT saved_items_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.family_items
    ADD CONSTRAINT family_items_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;
ALTER TABLE public.family_items
    ADD CONSTRAINT family_items_profile_id_note_source_turn_id_fkey
    FOREIGN KEY (profile_id, note_source_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE SET NULL (note_source_turn_id);

ALTER TABLE public.chat_files
    ADD CONSTRAINT chat_files_profile_id_turn_id_fkey
    FOREIGN KEY (profile_id, turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.saved_versions
    ADD CONSTRAINT saved_versions_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.voice_bindings
    ADD CONSTRAINT voice_bindings_profile_id_conversation_id_fkey
    FOREIGN KEY (profile_id, conversation_id)
        REFERENCES public.conversations(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.device_pairings
    ADD CONSTRAINT device_pairings_approved_by_fkey
    FOREIGN KEY (approved_by)
        REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE public.device_pairings
    ADD CONSTRAINT device_pairings_binding_id_fkey
    FOREIGN KEY (binding_id)
        REFERENCES public.voice_bindings(id) ON DELETE CASCADE;
ALTER TABLE public.device_pairings
    ADD CONSTRAINT device_pairings_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.device_calls
    ADD CONSTRAINT device_calls_binding_id_fkey
    FOREIGN KEY (binding_id)
        REFERENCES public.voice_bindings(id) ON DELETE CASCADE;
ALTER TABLE public.device_calls
    ADD CONSTRAINT device_calls_profile_id_conversation_id_fkey
    FOREIGN KEY (profile_id, conversation_id)
        REFERENCES public.conversations(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.device_call_messages
    ADD CONSTRAINT device_call_messages_call_id_fkey
    FOREIGN KEY (call_id)
        REFERENCES public.device_calls(id) ON DELETE CASCADE;

ALTER TABLE public.voice_attempts
    ADD CONSTRAINT voice_attempts_binding_id_fkey
    FOREIGN KEY (binding_id)
        REFERENCES public.voice_bindings(id) ON DELETE CASCADE;
ALTER TABLE public.voice_attempts
    ADD CONSTRAINT voice_attempts_call_id_fkey
    FOREIGN KEY (call_id)
        REFERENCES public.device_calls(id) ON DELETE SET NULL;

ALTER TABLE public.managed_sessions
    ADD CONSTRAINT managed_sessions_profile_id_conversation_id_fkey
    FOREIGN KEY (profile_id, conversation_id)
        REFERENCES public.conversations(profile_id, id) ON DELETE CASCADE;
ALTER TABLE public.managed_sessions
    ADD CONSTRAINT managed_sessions_profile_id_private_turn_id_fkey
    FOREIGN KEY (profile_id, private_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;
ALTER TABLE public.managed_sessions
    ADD CONSTRAINT managed_sessions_profile_id_project_turn_id_fkey
    FOREIGN KEY (profile_id, project_turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.managed_runs
    ADD CONSTRAINT managed_runs_profile_id_turn_id_fkey
    FOREIGN KEY (profile_id, turn_id)
        REFERENCES public.turns(profile_id, id) ON DELETE CASCADE;

ALTER TABLE public.workspace_jobs
    ADD CONSTRAINT workspace_jobs_game_source_turn_fkey
    FOREIGN KEY (game_source_turn)
        REFERENCES public.turns(id) ON DELETE SET NULL;

ALTER TABLE public.google_workspace_connections
    ADD CONSTRAINT google_workspace_connections_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.google_workspace_accounts
    ADD CONSTRAINT google_workspace_accounts_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;

ALTER TABLE public.google_workspace_actions
    ADD CONSTRAINT google_workspace_actions_conversation_id_fkey
    FOREIGN KEY (conversation_id)
        REFERENCES public.conversations(id) ON DELETE CASCADE;
ALTER TABLE public.google_workspace_actions
    ADD CONSTRAINT google_workspace_actions_profile_id_fkey
    FOREIGN KEY (profile_id)
        REFERENCES public.profiles(id) ON DELETE CASCADE;
ALTER TABLE public.google_workspace_actions
    ADD CONSTRAINT google_workspace_actions_turn_id_fkey
    FOREIGN KEY (turn_id)
        REFERENCES public.turns(id) ON DELETE CASCADE;

-- Read models
-- -----------
-- Each view runs with the calling role and observes its row-level policies.

CREATE VIEW public.sammy_call_requests WITH (security_invoker=true) AS
WITH missing AS MATERIALIZED (
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,a.call_message_id
    FROM public.voice_attempts a WHERE a.call_id IS NULL AND a.call_message_id IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.device_call_messages m WHERE m.id=a.call_message_id)
), links AS (
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,a.call_id,
    coalesce(a.call_message_id,(SELECT m.id FROM public.device_call_messages m
      WHERE m.call_id=a.call_id AND m.role='user' AND a.client_turn_id IN (
        m.request_key,m.selection_key))) AS call_message_id,
    'call'::text AS proof
    FROM public.voice_attempts a WHERE a.call_id IS NOT NULL
  UNION ALL
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,m.call_id,m.id,'message'::text AS text
    FROM public.voice_attempts a JOIN public.device_call_messages m ON m.id=a.call_message_id
    WHERE a.call_id IS NULL
  UNION ALL
  -- Keep these as separate indexed joins. Joining attempts to a union of
  -- both keys can still rescan the whole union once per attempt under RLS.
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,m.call_id,m.id,'key'::text AS text
    FROM public.voice_attempts a JOIN public.device_call_messages m
      ON m.role='user' AND m.request_key=a.client_turn_id
    WHERE a.call_id IS NULL AND a.call_message_id IS NULL
  UNION ALL
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,m.call_id,m.id,'key'::text AS text
    FROM public.voice_attempts a JOIN public.device_call_messages m
      ON m.role='user' AND m.selection_key=a.client_turn_id
    WHERE a.call_id IS NULL AND a.call_message_id IS NULL
  UNION ALL
  SELECT a.id,a.binding_id,a.context_revision,a.client_turn_id,c.id,a.call_message_id,'key'::text AS text
    FROM missing a JOIN public.device_calls c ON c.binding_id=a.binding_id
    WHERE a.client_turn_id IN (public.sammy_call_request_key(c.id,a.call_message_id),
                              public.sammy_call_request_key(c.id,a.call_message_id,true))
)
SELECT a.id AS turn_id,t.profile_id,t.conversation_id,a.call_id,
  m.id AS message_id, coalesce(a.call_message_id,a.client_turn_id) AS request_message,
  a.client_turn_id,a.proof='call' AS tracked,
  CASE WHEN t.reply_withdrawn_at IS NULL AND t.family_display_question=t.question
    AND m.state IN ('complete','interrupted')
    AND m.member_display=m.body
    THEN m.member_display END AS retry,
  action.receipt,
  CASE
    WHEN t.status<>'complete' OR m.state='withdrawn' THEN NULL
    WHEN t.reply_withdrawn_at IS NULL AND t.tool_outcomes @> '[{"tool":"memory"}]' THEN 'update'
    WHEN action.receipt OR EXISTS (SELECT FROM public.device_call_messages spoken
      WHERE spoken.call_id=p.id AND spoken.role='assistant' AND spoken.reply_request_id=a.client_turn_id) THEN NULL
    WHEN t.reply_withdrawn_at IS NOT NULL THEN 'removed'
    WHEN t.answer IS NULL THEN NULL
    WHEN t.answered_at>p.ended_at THEN 'late'
    WHEN t.tool_outcomes @> '[{"tool":"voice_playback","delivery":"thread"}]' THEN 'unspoken'
    -- Only new writers can distinguish a missing relay from a recorded one.
    WHEN p.ended_at IS NOT NULL AND (a.proof='call' OR (
      (m.id IS NULL OR (m.member_display=m.body AND t.family_display_question=t.question))
      AND NOT EXISTS (SELECT FROM public.device_call_messages spoken WHERE spoken.call_id=p.id AND spoken.role='assistant')
    )) THEN 'result'
    -- An exact recovered key proves ownership but may have no recorded
    -- receipt identity. Keep that formerly standalone answer accessible.
    WHEN p.ended_at IS NOT NULL AND a.proof='key' THEN 'legacy'
  END AS delivery
FROM links a
-- voice_attempt_id is unique and constrained to equal the turn ID.
JOIN LATERAL (
  SELECT id, profile_id, conversation_id, context_revision, question, answer, status, session_id,
    provider_run_id, deadline, created_at, voice_attempt_id, source_id, guest_ready_at, context_at,
    answered_at, input_sent_at, speaker_name, tool_sources, research_calls, weather_lat, weather_lon,
    device_alerts, weather_place, location_ticket, location_state, location_until, workspace_turn,
    origin_turn_id, project_result_for, requested_output, project_failed_at, failed_project_title,
    retry_request_id, project_input_turn_id, note_item_id, steers_turn_id, project_reserved_usd,
    tool_outcomes, project_checkpoint, checkpoint_web, checkpoint_images, project_sources,
    family_display_question, family_display_answer, project_brief, project_retry_of, project_retry_material,
    project_failure, project_phase, project_progress_at, project_step, project_execution_trace,
    project_waiting_for_input, google_member_id, private_google, project_checkpoint_status, model_settings,
    voice_note, reply_preview, reply_withdrawn_at, project_game_draft, asset_ref, asset_root,
    retained_asset_revision, deleted_game_release, memory_done, memory_due, memory_attempt, memory_request,
    memory_excluded
  FROM public.turns WHERE id=a.id AND voice_attempt_id IS NOT NULL LIMIT 1) t ON true
JOIN public.voice_bindings b ON b.id=a.binding_id AND b.profile_id=t.profile_id AND b.conversation_id=t.conversation_id
JOIN LATERAL (SELECT id,ended_at FROM public.device_calls
  WHERE id=a.call_id AND binding_id=b.id AND profile_id=t.profile_id AND conversation_id=t.conversation_id
    AND context_revision=t.context_revision AND context_revision=a.context_revision LIMIT 1) p ON true
LEFT JOIN public.device_call_messages m ON m.id=a.call_message_id
CROSS JOIN LATERAL (SELECT t.reply_withdrawn_at IS NULL AND (
  (t.project_failed_at IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.turns job JOIN public.turns posted ON posted.project_result_for=job.id
    WHERE job.origin_turn_id=t.id AND job.profile_id=t.profile_id
      AND posted.profile_id=t.profile_id AND posted.conversation_id=t.conversation_id))
  OR t.private_google OR EXISTS (
    SELECT FROM public.google_workspace_actions g WHERE g.profile_id=t.profile_id
      AND g.conversation_id=t.conversation_id AND g.turn_id=t.id)
  OR (t.note_item_id IS NULL AND t.tool_outcomes->-1->>'tool' IN ('note','recipe','image','pdf','edit_photo','edit_pdf')
    AND NOT t.tool_outcomes @? '$[*].artifactId')
) AS receipt) action
WHERE NOT t.voice_note AND t.origin_turn_id IS NULL AND t.project_result_for IS NULL
  AND (m.id IS NULL OR (m.role='user' AND m.call_id=p.id));

-- A copy receipt is an app event, never a statement by the member.
CREATE VIEW public.sammy_member_statements WITH (security_invoker=true) AS
 SELECT t.profile_id,t.conversation_id,t.context_revision,'turn'::text AS kind,t.id,t.created_at,
   t.question AS body,t.voice_note,c.project_title IS NOT NULL AS project,
   t.memory_done,t.memory_due,t.memory_attempt,
   NOT t.memory_excluded AND t.memory_request IS NULL AND NOT t.tool_outcomes @> '[{"tool":"memory"}]' AS learn
 FROM public.turns t JOIN public.conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
 LEFT JOIN public.voice_attempts a ON a.id=t.voice_attempt_id
 WHERE NOT c.archived AND NOT c.private_google_title AND t.status='complete' AND NOT t.private_google
   AND NOT t.version_copy AND t.origin_turn_id IS NULL AND t.reply_withdrawn_at IS NULL
   AND t.family_display_question=t.question AND t.family_display_answer=t.answer
   AND a.call_message_id IS NULL
 UNION ALL
 SELECT c.profile_id,c.conversation_id,c.context_revision,'speech'::text,m.id,m.created_at,
   m.body,false,false,m.memory_done,m.memory_due,m.memory_attempt,
   NOT EXISTS (SELECT FROM public.voice_attempts a JOIN public.turns t ON t.voice_attempt_id=a.id
     WHERE a.call_message_id=m.id AND t.profile_id=c.profile_id
       AND (t.memory_excluded OR t.memory_request IS NOT NULL OR t.tool_outcomes @> '[{"tool":"memory"}]'))
 FROM public.device_call_messages m JOIN public.device_calls c ON c.id=m.call_id
 JOIN public.conversations chat ON chat.id=c.conversation_id AND chat.profile_id=c.profile_id
 WHERE NOT chat.archived AND NOT chat.private_google_title AND chat.is_main
   AND m.role='user' AND m.state='complete' AND m.member_display=m.body
   AND NOT EXISTS (SELECT FROM public.voice_attempts a JOIN public.turns t ON t.voice_attempt_id=a.id
     WHERE a.call_message_id=m.id AND t.profile_id=c.profile_id
       AND (t.status<>'complete' OR t.private_google OR t.reply_withdrawn_at IS NOT NULL
         OR t.family_display_question IS DISTINCT FROM t.question OR t.family_display_answer IS DISTINCT FROM t.answer))
   AND (SELECT following.role='assistant' AND following.state='complete'
        FROM public.device_call_messages following WHERE following.call_id=m.call_id
          AND (following.created_at,following.id)>(m.created_at,m.id)
        ORDER BY following.created_at,following.id LIMIT 1);

CREATE VIEW public.sammy_memory_inputs WITH (security_invoker=true) AS
 SELECT s.profile_id,s.conversation_id,s.kind,s.id,s.created_at,s.body,s.voice_note,
   s.memory_done,s.memory_due,s.memory_attempt,NULL::jsonb AS memory_request,p.memory_revision,NULL::uuid AS call_message_id,true AS valid
 FROM public.sammy_member_statements s JOIN public.profiles p ON p.id=s.profile_id
 WHERE p.conversation_mode='managed' AND p.memory_enabled AND p.allow_auto_memory AND s.learn
   AND (NOT s.project OR p.allow_workspace) AND s.context_revision=p.context_revision
   AND s.created_at>greatest(p.automatic_memory_after,p.memory_edited_at)
 UNION ALL
 SELECT p.id,t.conversation_id,'turn'::text,t.id,t.created_at,t.question,t.voice_note,
   t.memory_done,t.memory_due,t.memory_attempt,t.memory_request,p.memory_revision,a.call_message_id,
   coalesce(p.conversation_mode='managed' AND p.memory_enabled AND t.context_revision=p.context_revision
     AND t.created_at>greatest(p.automatic_memory_after,p.memory_edited_at)
     AND NOT c.archived AND NOT c.private_google_title AND (c.project_title IS NULL OR p.allow_workspace)
     AND t.family_display_question=t.question AND t.family_display_answer=t.answer
     AND (a.call_message_id IS NULL OR EXISTS (
       SELECT FROM public.sammy_member_statements s WHERE s.profile_id=t.profile_id
         AND s.conversation_id=t.conversation_id AND s.id=a.call_message_id AND s.kind='speech'
         AND btrim(s.body)=btrim(t.question))), false)
 FROM public.turns t JOIN public.profiles p ON p.id=t.profile_id
 JOIN public.conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
 LEFT JOIN public.voice_attempts a ON a.id=t.voice_attempt_id
 WHERE t.memory_request IS NOT NULL AND t.status='complete' AND NOT t.private_google
   AND t.origin_turn_id IS NULL AND t.reply_withdrawn_at IS NULL;

CREATE VIEW public.sammy_title_calls WITH (security_invoker=true) AS
  SELECT c.id,c.profile_id,c.conversation_id,c.context_revision,c.display_title
    FROM public.device_calls c
    JOIN public.profiles p ON p.id=c.profile_id AND p.context_revision=c.context_revision
    JOIN public.conversations chat ON chat.id=c.conversation_id AND chat.profile_id=c.profile_id
    JOIN public.voice_bindings b ON b.id=c.binding_id AND b.profile_id=c.profile_id AND b.conversation_id=c.conversation_id
    WHERE c.ended_at IS NOT NULL AND p.conversation_mode='managed' AND chat.is_main
      AND NOT chat.archived AND NOT chat.private_google_title AND b.revoked_at IS NULL;

CREATE VIEW public.sammy_version_sources WITH (security_invoker=true) AS
  SELECT i.profile_id,i.id AS item,NULL::uuid AS delivery,'media:'||i.id AS ref,
    coalesce(i.version_root,t.asset_root,'media:'||i.id) AS series,
    coalesce(i.version_parent,CASE WHEN t.asset_root IS NOT NULL THEN t.asset_ref END) AS parent,
    i.created_at AS published,i.id AS tie
  FROM public.family_items i
  LEFT JOIN public.turns t ON t.id=i.id AND t.profile_id=i.profile_id
  WHERE i.status='ready' AND i.kind<>'link' AND NOT i.private_google
  UNION ALL
  SELECT f.profile_id,f.id,t.id,'file:'||f.id,
    CASE WHEN f.name ~* '[.]gbc?$' THEN 'game:'||t.conversation_id||':'||t.context_revision
         WHEN t.asset_root IS NOT NULL AND NOT EXISTS (
           SELECT FROM public.chat_files sibling WHERE sibling.turn_id=f.turn_id
             AND sibling.profile_id=f.profile_id AND sibling.output AND sibling.id<>f.id)
         THEN t.asset_root ELSE 'file:'||f.id END,
    CASE WHEN t.asset_root IS NOT NULL THEN t.asset_ref END,
    CASE WHEN f.name ~* '[.]gbc?$' THEN t.created_at ELSE coalesce(t.answered_at,t.created_at) END,t.id
  FROM public.chat_files f JOIN public.turns t ON t.profile_id=f.profile_id AND t.id=f.turn_id
  JOIN public.conversations c ON c.profile_id=f.profile_id AND c.id=t.conversation_id
  WHERE f.output AND f.family_preview_approved AND t.status='complete'
    AND c.project_title IS NOT NULL AND t.project_result_for IS NULL
    AND NOT t.private_google AND NOT t.project_game_draft;

-- Session identity, visibility and household settings
-- ---------------------------------------------------
-- The application sets sammy.owner and sammy.profile locally on each transaction.

CREATE FUNCTION public.sammy_owner() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT NULLIF(current_setting('sammy.owner', true),'') $$;

CREATE FUNCTION public.sammy_profile() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT NULLIF(current_setting('sammy.profile', true),'')::uuid $$;

CREATE FUNCTION public.sammy_visible_profile() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT id FROM public.profiles WHERE id = public.sammy_profile() $$;

CREATE FUNCTION public.sammy_admin_of(target uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships WHERE household_id=target
  AND user_id=public.sammy_owner() AND role='owner') $$;

CREATE FUNCTION public.sammy_profile_slug(recipient text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  WITH normalized AS (
    SELECT lower(translate(regexp_replace(normalize(recipient, NFKD), U&'[\0300-\036f]', '', 'g'), '''’', '')) AS name
  ), path AS (
    SELECT trim(both '-' FROM regexp_replace(name, '[^[:alnum:]]+', '-', 'g')) AS slug FROM normalized
  )
  SELECT slug FROM path WHERE slug NOT IN ('', 'api', 'sign-in', 'cdn-cgi')
$$;

CREATE FUNCTION public.sammy_suggest_recipient(profile_name text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $_$
  WITH candidate AS (
    SELECT trim(regexp_replace(trim(profile_name), '[''’]s +agent$', '', 'i')) AS name
  )
  SELECT name FROM candidate WHERE char_length(name) BETWEEN 1 AND 15 AND public.sammy_profile_slug(name) IS NOT NULL
$_$;

CREATE FUNCTION public.sammy_quiet_now(target uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce((
    SELECT CASE WHEN p.quiet_start IS NULL THEN false
      WHEN p.quiet_start < p.quiet_end THEN local.at >= p.quiet_start AND local.at < p.quiet_end
      ELSE local.at >= p.quiet_start OR local.at < p.quiet_end END
    FROM public.profiles p JOIN public.households h ON h.id=p.household_id
    CROSS JOIN LATERAL (SELECT (statement_timestamp() AT TIME ZONE h.time_zone)::time AS at) local
    WHERE p.id=target AND p.id=public.sammy_profile()
    AND (public.sammy_owner() IS NULL OR EXISTS (
      SELECT 1 FROM public.memberships m WHERE m.user_id=public.sammy_owner()
      AND m.household_id=p.household_id AND (m.role='owner' OR m.profile_id=p.id)
    ))
  ), false)
$$;

CREATE FUNCTION public.sammy_quiet_window()
    RETURNS TABLE(quiet boolean, changes_at timestamp with time zone, resumes text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  WITH schedule AS (
    SELECT public.sammy_quiet_now(p.id) AS active, p.quiet_start, p.quiet_end, h.time_zone,
      statement_timestamp() AT TIME ZONE h.time_zone AS local_now
    FROM public.profiles p JOIN public.households h ON h.id=p.household_id
    WHERE p.id=public.sammy_profile()
      AND (public.sammy_owner() IS NULL OR EXISTS (SELECT FROM public.memberships m
        WHERE m.household_id=p.household_id AND m.user_id=public.sammy_owner()
          AND (m.role='owner' OR m.profile_id=p.id)))
  )
  SELECT active, ((local_now::date + CASE WHEN local_now::time>=edge THEN 1 ELSE 0 END) + edge) AT TIME ZONE time_zone,
    to_char(quiet_end,'FMHH12:MI AM')
  FROM schedule CROSS JOIN LATERAL (SELECT CASE WHEN active THEN quiet_end ELSE quiet_start END AS edge) boundary
$$;

CREATE FUNCTION public.sammy_alert_zone() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT h.time_zone FROM public.profiles p JOIN public.households h ON h.id=p.household_id
  WHERE p.id=public.sammy_profile() AND public.sammy_owner() IS NULL
$$;

CREATE FUNCTION public.sammy_household_models() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce(s.models, '{}'::jsonb) FROM public.profiles p
  LEFT JOIN public.household_model_settings s ON s.household_id=p.household_id
  WHERE p.id=public.sammy_profile() AND (public.sammy_owner() IS NULL OR EXISTS (
    SELECT 1 FROM public.memberships m WHERE m.user_id=public.sammy_owner()
      AND m.household_id=p.household_id AND (m.role='owner' OR m.profile_id=p.id)
  ))
$$;

-- Runtime and worker functions
-- ----------------------------
-- Security definer routines pin their search path. Execution grants follow below.

CREATE FUNCTION public.sammy_claim_image(asset_tools boolean, supported integer)
    RETURNS TABLE(item_id uuid, owner_profile uuid, claim uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE public.family_items SET lease_until=now()+interval '4 minutes',lease_token=gen_random_uuid(),attempts=attempts+1
  WHERE id=(SELECT i.id FROM public.family_items i WHERE i.kind IN ('image','pdf') AND i.status IN ('pending','deleting')
    AND (asset_tools OR i.edit_request IS NULL) AND (i.status='deleting' OR i.worker_version<=supported)
    AND (i.lease_until IS NULL OR i.lease_until < now()) ORDER BY i.created_at FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING id,profile_id,lease_token
$$;

CREATE FUNCTION public.sammy_claim_image(asset_tools boolean)
    RETURNS TABLE(item_id uuid, owner_profile uuid, claim uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT * FROM public.sammy_claim_image(asset_tools,1)
$$;

CREATE FUNCTION public.sammy_claim_image() RETURNS TABLE(item_id uuid, owner_profile uuid, claim uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT * FROM public.sammy_claim_image(false)
$$;

CREATE FUNCTION public.sammy_claim_media_cleanup() RETURNS TABLE(object_key text, claim uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE public.media_upload_cleanup c
  SET cleanup_claim=gen_random_uuid(), cleanup_after=now()+interval '1 minute'
  WHERE c.object_key=(
    SELECT u.object_key FROM public.media_upload_cleanup u WHERE u.cleanup_after<=now()
    ORDER BY u.cleanup_after FOR UPDATE SKIP LOCKED LIMIT 1
  )
  RETURNING c.object_key,c.cleanup_claim
$$;

CREATE FUNCTION public.sammy_delete_project_version(file_id uuid) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  member uuid := public.sammy_profile();
  delivery uuid;
  thread uuid;
  files uuid[];
  game boolean;
BEGIN
  PERFORM 1 FROM public.profiles p JOIN public.memberships m ON p.household_id=m.household_id
    WHERE p.id=member AND m.user_id=public.sammy_owner() AND (m.role='owner' OR m.profile_id=member)
    FOR UPDATE OF p;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT t.id,t.conversation_id INTO delivery,thread
    FROM public.chat_files f JOIN public.turns t ON t.id=f.turn_id AND t.profile_id=f.profile_id
    JOIN public.conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
    WHERE f.profile_id=member AND f.id=file_id AND f.output AND f.family_preview_approved AND NOT f.hidden_from_saved
      AND c.project_title IS NOT NULL AND t.status='complete' AND t.reply_withdrawn_at IS NULL
      AND t.project_result_for IS NULL
    FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT array_agg(f.id),bool_or(f.name ~* '[.]gbc?$') INTO files,game
    FROM public.chat_files f JOIN public.turns t ON t.id=f.turn_id AND t.profile_id=f.profile_id
    WHERE f.profile_id=member AND f.output AND (t.id=delivery OR t.project_result_for=delivery);
  IF EXISTS (SELECT FROM public.turns t WHERE t.profile_id=member AND
      ((t.conversation_id=thread AND t.status IN ('running','pending')) OR
        (t.asset_ref IN (SELECT 'file:'||id::text FROM unnest(files) id) AND
          (t.status IN ('running','pending') OR EXISTS (SELECT FROM public.family_items i
            WHERE i.id=t.id AND i.profile_id=member AND i.status='pending')))))
    THEN RETURN '{}'::uuid[]; END IF;

  -- Remove matching downloads from the admin review page as well. Keep
  -- verdicts, feedback and distinct attempts available for troubleshooting.
  UPDATE public.project_reviews r SET filename=NULL, content=NULL
    WHERE r.profile_id=member AND r.turn_id=delivery AND r.content IS NOT NULL
      AND EXISTS (SELECT FROM public.chat_files f WHERE f.id=ANY(files)
        AND f.profile_id=member AND f.output AND f.content=r.content);
  DELETE FROM public.chat_files WHERE profile_id=member AND id=ANY(files) AND output;
  UPDATE public.turns SET project_checkpoint=NULL,project_sources=NULL,project_checkpoint_status='unavailable',
      project_retry_material=NULL,retained_asset_revision=NULL,deleted_game_release=(id=delivery AND game),
      project_waiting_for_input=false,answer='The files for this version were deleted.',
      family_display_answer='The files for this version were deleted.'
    WHERE profile_id=member AND (id=delivery OR project_result_for=delivery);
  RETURN files;
END $_$;

CREATE FUNCTION public.sammy_device_profile(token_digest bytea) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$ SELECT profile_id FROM public.voice_bindings WHERE token_hash = token_digest AND revoked_at IS NULL AND expires_at > now() $$;

CREATE FUNCTION public.sammy_due_billing_connections() RETURNS TABLE(household_id uuid, provider text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT b.household_id, b.provider FROM public.household_billing b
  WHERE b.sealed_key IS NOT NULL AND b.last_attempt <= now() - interval '1 hour'
$$;

CREATE FUNCTION public.sammy_due_browser_turns(asset_tools boolean, saved_followups boolean)
    RETURNS TABLE(turn_id uuid, profile_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT j.turn_id,j.profile_id FROM public.browser_turn_jobs j
    WHERE j.due<=clock_timestamp() AND j.worker_version=1 AND (asset_tools OR NOT j.asset_tools)
      AND (saved_followups OR NOT j.saved_followup)
    ORDER BY j.due,j.turn_id LIMIT 16
$$;

CREATE FUNCTION public.sammy_due_browser_turns(asset_tools boolean)
    RETURNS TABLE(turn_id uuid, profile_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT j.turn_id,j.profile_id FROM public.browser_turn_jobs j
  WHERE j.due <= clock_timestamp() AND (asset_tools OR NOT j.asset_tools) AND NOT j.saved_followup
  ORDER BY j.due,j.turn_id LIMIT 16
$$;

CREATE FUNCTION public.sammy_due_browser_turns(supported integer)
    RETURNS TABLE(turn_id uuid, profile_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT j.turn_id,j.profile_id FROM public.browser_turn_jobs j
    WHERE j.due<=clock_timestamp() AND j.worker_version<=supported
    ORDER BY j.due,j.turn_id LIMIT 16
$$;

CREATE FUNCTION public.sammy_due_browser_turns() RETURNS TABLE(turn_id uuid, profile_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT j.turn_id,j.profile_id FROM public.browser_turn_jobs j
  WHERE j.due <= clock_timestamp() AND NOT j.asset_tools
  ORDER BY j.due,j.turn_id LIMIT 16
$$;

CREATE FUNCTION public.sammy_due_call_title() RETURNS TABLE(profile_id uuid, call_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT c.profile_id,c.id FROM public.device_calls c
    WHERE c.ended_at<=now()-interval '15 seconds' AND c.title_state IN ('waiting','naming')
      AND coalesce(c.title_due,c.ended_at)<=now()
    ORDER BY coalesce(c.title_due,c.ended_at),c.id LIMIT 1
$$;

CREATE FUNCTION public.sammy_due_memory(automatic boolean DEFAULT true)
    RETURNS TABLE(profile_id uuid, conversation_id uuid, requested boolean)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT i.profile_id,i.conversation_id,i.memory_request IS NOT NULL
    FROM public.sammy_memory_inputs i
    WHERE NOT i.memory_done AND coalesce(i.memory_due,i.created_at)<=now()
      AND ((i.memory_request IS NOT NULL AND (i.valid OR i.created_at<=now()-interval '2 minutes'))
        OR (automatic AND i.memory_request IS NULL AND i.created_at<=now()-interval '12 seconds'
          AND (i.created_at<=now()-interval '90 seconds' OR NOT EXISTS (
            SELECT FROM public.sammy_memory_inputs newer
            WHERE newer.profile_id=i.profile_id AND newer.conversation_id=i.conversation_id
              AND NOT newer.memory_done AND newer.created_at>now()-interval '12 seconds'))))
    ORDER BY i.memory_request IS NOT NULL DESC,i.created_at,i.id LIMIT 1
$$;

CREATE FUNCTION public.sammy_expire_device_calls() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE stale record;
BEGIN
  FOR stale IN
    SELECT c.id FROM public.device_calls c JOIN public.voice_bindings b ON b.id=c.binding_id
    JOIN public.profiles p ON p.id=c.profile_id
    WHERE c.ended_at IS NULL AND (c.lease_until<=now() OR b.revoked_at IS NOT NULL OR b.expires_at<=now()
      OR c.context_revision<>p.context_revision OR p.conversation_mode<>'managed')
    ORDER BY c.lease_until LIMIT 64 FOR UPDATE OF c SKIP LOCKED
  LOOP
    UPDATE public.device_call_messages SET state=CASE WHEN role='assistant' THEN 'withdrawn' ELSE 'interrupted' END,
      body=CASE WHEN role='assistant' THEN 'Response removed.' ELSE body END WHERE call_id=stale.id AND state='streaming';
    UPDATE public.device_calls SET ended_at=clock_timestamp(),end_reason='expired' WHERE id=stale.id;
  END LOOP;
END $$;

CREATE FUNCTION public.sammy_expire_google_workspace_actions() RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  UPDATE public.google_workspace_actions SET status='unknown',arguments=NULL
    WHERE status='running' AND started_at < now()-interval '2 minutes';
  DELETE FROM public.google_workspace_actions WHERE expires_at < now()
$$;

CREATE FUNCTION public.sammy_expire_pairings() RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$ DELETE FROM public.device_pairings WHERE expires_at <= clock_timestamp()
  AND (claimed_at IS NULL OR claimed_at <= clock_timestamp() - interval '2 minutes') $$;

CREATE FUNCTION public.sammy_expire_reply_reviews() RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  WITH expired AS (
    DELETE FROM public.reply_reviews WHERE id IN (
      SELECT id FROM public.reply_reviews WHERE created_at<=statement_timestamp()-interval '2160 hours'
      ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED)
    RETURNING created_at,verdict,assessment
  )
  INSERT INTO public.reply_review_totals AS previous(month,verdict,assessment,total)
    SELECT date_trunc('month',created_at AT TIME ZONE 'UTC')::date,verdict,coalesce(assessment,'unrated'),count(*)
      FROM expired GROUP BY 1,2,3
    ON CONFLICT(month,verdict,assessment) DO UPDATE SET total=previous.total+excluded.total;
$$;

CREATE FUNCTION public.sammy_finish_media_cleanup(p_key text, p_claim uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DELETE FROM public.media_upload_cleanup WHERE object_key=p_key AND cleanup_claim=p_claim
$$;

CREATE FUNCTION public.sammy_has_images(p uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT EXISTS(SELECT 1 FROM public.family_items WHERE profile_id=p AND kind IN ('image','pdf'))
$$;

CREATE FUNCTION public.sammy_pending_google_approvals()
    RETURNS TABLE(id uuid, profile_id uuid, reviewer text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT a.id,a.profile_id,m.user_id
  FROM public.google_workspace_actions a
  JOIN public.google_workspace_accounts c ON c.profile_id=a.profile_id AND c.connection_id=a.connection_id
    AND c.member_id=a.member_id AND NOT c.needs_reauth AND a.product=ANY(c.services)
  JOIN public.turns t ON t.id=a.turn_id AND t.profile_id=a.profile_id AND t.status='complete' AND t.reply_withdrawn_at IS NULL
    AND t.context_revision=a.context_revision AND t.google_member_id=a.member_id
    AND t.answer='[Review Google request](/account/google?approval='||a.id::text||')'
  JOIN public.profiles p ON p.id=a.profile_id AND p.context_revision=a.context_revision
    AND (t.origin_turn_id IS NULL OR p.allow_workspace)
  JOIN public.memberships m ON m.household_id=p.household_id AND (m.role='owner' OR m.profile_id=p.id)
    AND m.user_id=coalesce(a.reviewed_by,a.member_id)
  WHERE a.inline_approval AND a.status='pending' AND a.expires_at>now()
    AND (NOT a.draft_reviewed OR a.reviewed_by IS NOT NULL)
    AND NOT EXISTS(SELECT FROM public.turns s WHERE s.steers_turn_id=t.id AND s.created_at>t.answered_at)
  ORDER BY a.expires_at,a.id
  LIMIT 8
$$;

CREATE FUNCTION public.sammy_review_access(member uuid, turn uuid, speech uuid, recorded timestamp with time zone)
    RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT recorded > statement_timestamp()-interval '2160 hours'
    AND member=public.sammy_visible_profile()
    AND EXISTS (SELECT FROM public.profiles p WHERE p.id=member AND public.sammy_admin_of(p.household_id)
      AND (EXISTS (SELECT FROM public.turns t WHERE t.id=turn AND t.profile_id=p.id
             AND t.context_revision=p.context_revision AND NOT t.private_google)
        OR EXISTS (SELECT FROM public.device_call_messages m JOIN public.device_calls c ON c.id=m.call_id
             WHERE m.id=speech AND c.profile_id=p.id AND c.context_revision=p.context_revision
               AND m.role='assistant' AND m.state='withdrawn')));
$$;

CREATE FUNCTION public.sammy_revoke_pdfs_for_profile(profile uuid) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
  -- Terminal state fences old leases even if the household reenables files
  -- before the worker checks the updated permission.
  WITH cancelled AS (
    UPDATE public.family_items SET status='failed',job_input=NULL,lease_until=NULL,lease_token=NULL
    WHERE profile_id=profile AND kind='pdf' AND status='pending'
    RETURNING id
  )
  UPDATE public.turns t SET tool_outcomes=t.tool_outcomes||
    '[{"tool":"pdf","outcome":"Parental controls have turned off file creation."}]'::jsonb
  WHERE t.profile_id=profile AND EXISTS (
    SELECT 1 FROM cancelled i WHERE t.id=i.id OR
      t.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',i.id))
  );
$$;

-- Trigger functions
-- -----------------

CREATE FUNCTION public.sammy_call_source_changed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE target uuid; previous uuid;
BEGIN
  IF TG_TABLE_NAME='turns' THEN
    -- A voice attempt may link to the call through its original speech message.
    SELECT coalesce(a.call_id,m.call_id) INTO target FROM public.voice_attempts a
      LEFT JOIN public.device_call_messages m ON a.call_id IS NULL AND m.id=a.call_message_id AND m.role='user'
      WHERE a.id=coalesce(NEW.voice_attempt_id,OLD.voice_attempt_id);
  ELSE
    target := NEW.call_id;
    previous := OLD.call_id;
  END IF;
  UPDATE public.device_calls SET display_title=NULL,
    title_state=CASE WHEN title_state='ready' OR title_attempt>=2 THEN 'invalid' ELSE 'waiting' END,
    title_due=clock_timestamp()+interval '15 seconds'
    WHERE id IN (target,previous) AND ended_at IS NOT NULL AND title_state IN ('waiting','ready','naming');
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_change_profile_tools() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  web_removed boolean := OLD.allow_web AND NOT NEW.allow_web;
  images_removed boolean := OLD.allow_images AND NOT NEW.allow_images;
  projects_removed boolean := OLD.allow_workspace AND NOT NEW.allow_workspace;
BEGIN
  IF web_removed OR images_removed OR projects_removed THEN
    UPDATE public.turns t SET status='cancelled'
      WHERE t.profile_id=OLD.id AND t.status IN ('pending','running') AND (
        (projects_removed AND t.workspace_turn)
        OR (web_removed AND (t.checkpoint_web OR t.research_calls>0 OR t.tool_sources <> '[]'::jsonb))
        OR (images_removed AND t.checkpoint_images)
        OR EXISTS (SELECT FROM public.workspace_jobs j WHERE j.turn_id=t.id AND j.profile_id=t.profile_id
          AND ((web_removed AND j.web_requests <> '{}'::jsonb)
            OR (images_removed AND j.illustrations <> '{}'::jsonb))));
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_check_profile_details() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF public.sammy_owner() IS NULL OR
       (NEW.birthday IS DISTINCT FROM OLD.birthday AND NOT public.sammy_admin_of(OLD.household_id)) THEN
      RAISE EXCEPTION 'Profile edit unavailable' USING ERRCODE='42501';
    END IF;
    IF NEW.birthday IS NOT DISTINCT FROM OLD.birthday THEN RETURN NEW; END IF;
  END IF;
  IF NEW.birthday IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.households h WHERE h.id=NEW.household_id
      AND NEW.birthday BETWEEN DATE '0001-01-01' AND (statement_timestamp() AT TIME ZONE h.time_zone)::date
  ) THEN
    RAISE EXCEPTION 'Invalid birthday' USING ERRCODE='23514', CONSTRAINT='profiles_birthday';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_changed_display() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_TABLE_NAME='conversations' THEN
    IF NEW.family_display_title IS NOT DISTINCT FROM OLD.family_display_title THEN NEW.family_display_title=NULL; END IF;
  ELSIF TG_TABLE_NAME='turns' THEN
    IF NEW.question IS DISTINCT FROM OLD.question THEN NEW.family_display_question=NULL; END IF;
    IF NEW.answer IS DISTINCT FROM OLD.answer AND NEW.family_display_answer IS NOT DISTINCT FROM OLD.family_display_answer THEN NEW.family_display_answer=NULL; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_media_draft() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.media_draft := NULL;
  NEW.media_draft_description := NULL;
  NEW.media_draft_source := NULL;
  NEW.media_generation_started := false;
  NEW.media_reviewed := false;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_source_preview() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.preview_small := NULL;
  NEW.preview_large := NULL;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_speech_approval() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.reply_approved := false;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_terminal_preview() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.reply_preview := NULL;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_clear_turn_location() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.status IN ('complete','cancelled','failed') THEN
    NEW.weather_lat := NULL;
    NEW.weather_lon := NULL;
    NEW.weather_place := NULL;
    NEW.location_ticket := NULL;
    NEW.location_state := NULL;
    NEW.location_until := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_create_main_chat() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  INSERT INTO public.conversations(profile_id,is_main) VALUES (NEW.id,true);
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_device_history_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE member uuid; thread uuid;
BEGIN
  IF TG_TABLE_NAME='device_calls' THEN
    member := NEW.profile_id; thread := NEW.conversation_id;
  ELSE
    SELECT c.profile_id,c.conversation_id INTO member,thread FROM public.device_calls c WHERE c.id=NEW.call_id;
  END IF;
  INSERT INTO public.history_revisions(profile_id,scope_key,revision) VALUES(member,thread::text,1)
    ON CONFLICT(profile_id,scope_key) DO UPDATE SET revision=public.history_revisions.revision+1;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_finish_browser_turn_job() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF TG_TABLE_NAME = 'turns' THEN
    DELETE FROM public.browser_turn_jobs WHERE turn_id = NEW.id AND profile_id = NEW.profile_id;
  ELSE
    DELETE FROM public.browser_turn_jobs WHERE turn_id = NEW.turn_id AND profile_id = NEW.profile_id;
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.sammy_forget_legacy_fact() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  DELETE FROM public.approved_facts WHERE profile_id=OLD.profile_id AND key=OLD.legacy_key;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_forget_legacy_link() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  DELETE FROM public.saved_items WHERE profile_id=OLD.profile_id AND source_id=OLD.legacy_source_id;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_guard_profile_rules() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT public.sammy_admin_of(OLD.household_id) THEN
    RAISE EXCEPTION 'Household admin required' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_guard_voice_settings() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT public.sammy_admin_of(OLD.household_id) THEN
    RAISE EXCEPTION 'Household admin required' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_history_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  member uuid;
  threads uuid[] := '{}';
  related uuid[] := '{}';
  sidebar boolean := false;
BEGIN
  IF TG_TABLE_NAME='profiles' THEN member := NEW.id;
  ELSE member := coalesce(NEW.profile_id,OLD.profile_id); END IF;
  IF NOT EXISTS (SELECT FROM public.profiles WHERE id=member) THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='profiles' THEN
    sidebar := true;
    SELECT ARRAY(SELECT id FROM public.conversations WHERE profile_id=member) INTO threads;
  ELSIF TG_TABLE_NAME='conversations' THEN
    sidebar := NOT coalesce(NEW.is_main,OLD.is_main);
    IF TG_OP='UPDATE' AND ROW(NEW.project_title,NEW.chat_title,NEW.family_display_title,NEW.archived)
       IS DISTINCT FROM ROW(OLD.project_title,OLD.chat_title,OLD.family_display_title,OLD.archived) THEN
      threads := ARRAY[NEW.id];
      SELECT threads || ARRAY(SELECT DISTINCT parent.conversation_id FROM public.turns job
        JOIN public.turns parent ON parent.profile_id=member AND (parent.id=job.origin_turn_id OR parent.project_result_for=job.id OR parent.steers_turn_id=job.id)
        WHERE job.profile_id=member AND job.conversation_id=NEW.id) INTO threads;
    ELSIF TG_OP='DELETE' THEN
      threads := ARRAY[OLD.id];
    END IF;
  ELSIF TG_TABLE_NAME='turns' THEN
    threads := ARRAY[NEW.conversation_id,OLD.conversation_id];
    related := ARRAY[NEW.steers_turn_id,OLD.steers_turn_id,NEW.origin_turn_id,OLD.origin_turn_id];
    -- Project references can appear in the origin, receipts, or steering from another thread.
    IF coalesce(NEW.origin_turn_id,OLD.origin_turn_id) IS NOT NULL THEN
      SELECT threads || ARRAY(SELECT t.conversation_id FROM public.turns t WHERE t.profile_id=member
        AND (t.steers_turn_id=coalesce(NEW.id,OLD.id) OR t.project_result_for=coalesce(NEW.id,OLD.id))) INTO threads;
    END IF;
    IF TG_OP<>'UPDATE' OR ROW(NEW.created_at,NEW.answered_at,NEW.project_failed_at,NEW.steers_turn_id,NEW.question,NEW.conversation_id)
        IS DISTINCT FROM ROW(OLD.created_at,OLD.answered_at,OLD.project_failed_at,OLD.steers_turn_id,OLD.question,OLD.conversation_id) THEN
      sidebar := EXISTS (SELECT FROM public.conversations c WHERE c.profile_id=member AND NOT c.is_main
        AND (c.id=ANY(threads) OR c.id IN (SELECT conversation_id FROM public.turns WHERE profile_id=member AND id=ANY(ARRAY[NEW.steers_turn_id,OLD.steers_turn_id]))));
    END IF;
  ELSIF TG_TABLE_NAME='chat_files' THEN
    related := ARRAY[NEW.turn_id,OLD.turn_id];
  ELSE
    SELECT ARRAY(SELECT t.id FROM public.turns t WHERE t.profile_id=member AND
      (t.id=ANY(ARRAY[NEW.id,OLD.id,NEW.note_source_turn_id,OLD.note_source_turn_id])
       OR t.note_item_id=coalesce(NEW.id,OLD.id)
       OR t.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',coalesce(NEW.id,OLD.id))))) INTO related;
  END IF;
  IF cardinality(related)>0 THEN
    SELECT threads || ARRAY(SELECT conversation_id FROM public.turns WHERE profile_id=member
      AND (id=ANY(related) OR project_result_for=ANY(related))) INTO threads;
  END IF;
  INSERT INTO public.history_revisions(profile_id,scope_key,revision)
    SELECT member,key,1 FROM (
      SELECT id::text AS key FROM unnest(threads) id WHERE id IS NOT NULL
      UNION SELECT 'sidebar' WHERE sidebar
    ) keys ORDER BY key
    ON CONFLICT(profile_id,scope_key) DO UPDATE SET revision=public.history_revisions.revision+1;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_index_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE entry record;
BEGIN
  FOR entry IN SELECT s.* FROM public.sammy_version_sources s
    WHERE s.profile_id=NEW.profile_id AND
      CASE TG_TABLE_NAME WHEN 'turns' THEN s.delivery=NEW.id
        WHEN 'chat_files' THEN s.item=NEW.id AND s.delivery IS NOT NULL
        ELSE s.item=NEW.id AND s.delivery IS NULL END
  LOOP
    INSERT INTO public.saved_versions(profile_id,ref,series,number,parent)
      SELECT entry.profile_id,entry.ref,entry.series,coalesce(max(v.number),
        CASE WHEN entry.series<>entry.ref AND entry.series NOT LIKE 'game:%' THEN 1 ELSE 0 END)+1,entry.parent
      FROM public.saved_versions v WHERE v.profile_id=entry.profile_id AND v.series=entry.series
      ON CONFLICT (profile_id,ref) DO NOTHING;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_inherit_household_tools() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  SELECT allow_web,allow_images,allow_workspace INTO STRICT NEW.allow_web,NEW.allow_images,NEW.allow_workspace
    FROM public.households WHERE id=NEW.household_id FOR SHARE;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_invalidate_managed_state() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF TG_TABLE_NAME='profiles' THEN
    DELETE FROM public.managed_sessions WHERE profile_id=OLD.id;
  ELSIF TG_TABLE_NAME='turns' AND TG_OP='UPDATE' THEN
    DELETE FROM public.managed_sessions WHERE profile_id=OLD.profile_id AND project_turn_id=OLD.id;
    -- A cancelled/incomplete parent run may have advanced its native history.
    IF NEW.status IN ('cancelled','failed') THEN
      DELETE FROM public.managed_sessions s USING public.managed_runs r
        WHERE r.turn_id=OLD.id AND r.binding_id=s.id;
    END IF;
    DELETE FROM public.managed_runs WHERE profile_id=OLD.profile_id AND turn_id=OLD.id;
  ELSE
    DELETE FROM public.managed_sessions WHERE profile_id=OLD.profile_id;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_mark_project_failure() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  UPDATE public.turns parent
  SET project_failed_at=clock_timestamp(), failed_project_title=c.project_title, requested_output=NEW.requested_output,
      family_display_answer=CASE WHEN p.conversation_mode='managed' THEN 'I couldn’t finish this project. You can ask me to try again.' END,
      answer=CASE WHEN p.conversation_mode='managed' THEN 'I couldn’t finish this project. You can ask me to try again.'
                  ELSE 'I couldn’t finish “' || coalesce(c.project_title,'this project') || '”. You can ask me to try again.' END
  FROM public.conversations c JOIN public.profiles p ON p.id=c.profile_id
  WHERE parent.profile_id=NEW.profile_id AND parent.id=NEW.origin_turn_id AND parent.context_revision=NEW.context_revision
    AND c.id=NEW.conversation_id AND c.profile_id=NEW.profile_id AND parent.status='complete';
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_memory_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  UPDATE public.profiles SET memory_revision=memory_revision+1,
    memory_edited_at=CASE WHEN TG_OP='DELETE' OR (TG_OP='UPDATE' AND NEW.source<>'automatic')
      THEN clock_timestamp() ELSE memory_edited_at END
    WHERE id=coalesce(NEW.profile_id,OLD.profile_id);
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_memory_settings() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.automatic_memory_after := clock_timestamp();
  NEW.memory_revision := OLD.memory_revision+1;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_name_profile() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.profile_slug := public.sammy_profile_slug(NEW.name);
  IF NEW.profile_slug IS NULL THEN
    RAISE EXCEPTION 'Invalid profile address' USING ERRCODE='23514',CONSTRAINT='profiles_name_address';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_project_failed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  reason constant text := 'The project ran out of time before it could finish.';
BEGIN
  IF NEW.deadline<=now() AND NEW.project_failure IS NULL THEN
    NEW.project_failure := reason;
    NEW.tool_outcomes := NEW.tool_outcomes || jsonb_build_array(jsonb_build_object('tool','project','outcome',reason));
  END IF;
  SELECT jsonb_build_object('images',CASE WHEN p.allow_images THEN j.illustrations ELSE '{}'::jsonb END,
    'research',CASE WHEN p.allow_web THEN j.web_requests ELSE '{}'::jsonb END)
    INTO NEW.project_retry_material
    FROM public.workspace_jobs j JOIN public.profiles p ON j.profile_id=p.id
    WHERE j.turn_id=NEW.id AND j.profile_id=NEW.profile_id AND p.context_revision=NEW.context_revision
      AND p.allow_workspace AND p.conversation_mode='managed' AND NOT NEW.private_google AND NOT j.native_private_google
      AND (j.illustrations<>'{}'::jsonb OR j.web_requests<>'{}'::jsonb);
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_record_generated_image() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  INSERT INTO public.profile_usage_events (profile_id,kind,event_id)
  VALUES (NEW.profile_id,'image',NEW.id::text) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_reserve_profile_link() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  INSERT INTO public.profile_links(slug,profile_id) VALUES (NEW.profile_slug,NEW.id)
    ON CONFLICT (slug) DO NOTHING;
  IF NOT EXISTS (SELECT FROM public.profile_links WHERE slug=NEW.profile_slug AND profile_id=NEW.id) THEN
    RAISE EXCEPTION 'Profile address in use' USING ERRCODE='23505',CONSTRAINT='profiles_profile_slug_key';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_retire_managed_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  INSERT INTO public.managed_session_cleanup(id,config_id,remote_id,due) VALUES(OLD.id,OLD.config_id,OLD.remote_id,
    CASE WHEN OLD.remote_id IS NULL THEN now()+interval '1 minute' ELSE now() END);
  UPDATE public.managed_runs SET state='failed',reply=NULL WHERE binding_id=OLD.id AND state IN ('sending','running');
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_retire_private_context() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  DELETE FROM public.managed_sessions WHERE profile_id=NEW.profile_id AND private_turn_id=NEW.id;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_revoke_call_titles() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  UPDATE public.device_calls SET title_state='invalid',display_title=NULL,title_due=NULL
    WHERE title_state IN ('waiting','naming','ready') AND CASE TG_TABLE_NAME
      WHEN 'profiles' THEN profile_id=OLD.id
      WHEN 'voice_bindings' THEN binding_id=OLD.id
      WHEN 'conversations' THEN conversation_id=OLD.id END;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_revoke_pending_pdfs() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  PERFORM public.sammy_revoke_pdfs_for_profile(NEW.id);
  RETURN NEW;
END $$;

CREATE FUNCTION public.sammy_saved_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE member uuid;
BEGIN
  IF TG_TABLE_NAME='profiles' THEN
    member := NEW.id;
  ELSE
    member := coalesce(NEW.profile_id,OLD.profile_id);
  END IF;
  IF TG_TABLE_NAME='chat_files' THEN
    IF NOT (coalesce(NEW.output,false) OR coalesce(OLD.output,false)) THEN RETURN NULL; END IF;
  ELSIF TG_TABLE_NAME='turns' THEN
    -- An output removed from Saved may still be on an older chat page.
    -- Its reader and attachment controls must also see a late withdrawal.
    IF NOT EXISTS (SELECT FROM public.chat_files f WHERE f.profile_id=member AND f.turn_id=NEW.id
      AND f.output) THEN RETURN NULL; END IF;
  ELSIF TG_TABLE_NAME='conversations' THEN
    IF OLD.project_title IS NULL AND NEW.project_title IS NULL THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO public.history_revisions(profile_id,scope_key,revision)
    SELECT id,'saved',1 FROM public.profiles WHERE id=member
    ON CONFLICT(profile_id,scope_key) DO UPDATE SET revision=public.history_revisions.revision+1;
  IF FOUND THEN PERFORM pg_catalog.pg_notify('sammy_saved_changed',''); END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.sammy_timestamp_project_end() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  NEW.answered_at := coalesce(NEW.answered_at,clock_timestamp());
  RETURN NEW;
END $$;

-- Triggers by table
-- -----------------

CREATE TRIGGER admin_profile_rules BEFORE UPDATE ON public.profiles
    FOR EACH ROW
    WHEN (new.quiet_start IS DISTINCT FROM old.quiet_start
        OR new.quiet_end IS DISTINCT FROM old.quiet_end
        OR new.allow_auto_memory IS DISTINCT FROM old.allow_auto_memory)
    EXECUTE FUNCTION public.sammy_guard_profile_rules();
CREATE TRIGGER admin_voice_settings BEFORE UPDATE OF conversation_mode, alternate_voice ON public.profiles
    FOR EACH ROW
    WHEN (new.conversation_mode IS DISTINCT FROM old.conversation_mode
        OR new.alternate_voice IS DISTINCT FROM old.alternate_voice)
    EXECUTE FUNCTION public.sammy_guard_voice_settings();
CREATE TRIGGER change_profile_tools BEFORE UPDATE ON public.profiles
    FOR EACH ROW
    WHEN (new.allow_web IS DISTINCT FROM old.allow_web
        OR new.allow_images IS DISTINCT FROM old.allow_images
        OR new.allow_workspace IS DISTINCT FROM old.allow_workspace)
    EXECUTE FUNCTION public.sammy_change_profile_tools();
CREATE TRIGGER history_mode AFTER UPDATE OF conversation_mode ON public.profiles
    FOR EACH ROW
    WHEN (new.conversation_mode IS DISTINCT FROM old.conversation_mode)
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER inherit_household_tools BEFORE INSERT ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_inherit_household_tools();
CREATE TRIGGER managed_policy_revision AFTER UPDATE ON public.profiles
    FOR EACH ROW
    WHEN (old.context_revision IS DISTINCT FROM new.context_revision
        OR old.conversation_mode IS DISTINCT FROM new.conversation_mode)
    EXECUTE FUNCTION public.sammy_invalidate_managed_state();
CREATE TRIGGER memory_settings BEFORE UPDATE OF memory_enabled, allow_auto_memory, conversation_mode ON
    public.profiles
    FOR EACH ROW
    WHEN (new.memory_enabled IS DISTINCT FROM old.memory_enabled
        OR new.allow_auto_memory IS DISTINCT FROM old.allow_auto_memory
        OR new.conversation_mode IS DISTINCT FROM old.conversation_mode)
    EXECUTE FUNCTION public.sammy_memory_settings();
CREATE TRIGGER profile_details BEFORE INSERT OR UPDATE OF preferred_name, gender_or_pronouns, birthday ON
    public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_check_profile_details();
CREATE TRIGGER profile_name_address BEFORE INSERT OR UPDATE OF name ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_name_profile();
CREATE TRIGGER profile_reserve_address AFTER INSERT OR UPDATE OF name ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_reserve_profile_link();
CREATE TRIGGER revoke_pending_pdfs AFTER UPDATE OF allow_workspace ON public.profiles
    FOR EACH ROW
    WHEN (old.allow_workspace AND NOT new.allow_workspace)
    EXECUTE FUNCTION public.sammy_revoke_pending_pdfs();
CREATE TRIGGER revoke_profile_titles AFTER UPDATE OF context_revision, conversation_mode ON public.profiles
    FOR EACH ROW
    WHEN (old.context_revision IS DISTINCT FROM new.context_revision
        OR old.conversation_mode IS DISTINCT FROM new.conversation_mode)
    EXECUTE FUNCTION public.sammy_revoke_call_titles();
CREATE TRIGGER sammy_main_after_profile AFTER INSERT ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_create_main_chat();
CREATE TRIGGER saved_mode AFTER UPDATE OF conversation_mode ON public.profiles
    FOR EACH ROW
    WHEN (new.conversation_mode IS DISTINCT FROM old.conversation_mode)
    EXECUTE FUNCTION public.sammy_saved_change();

CREATE TRIGGER clear_changed_title BEFORE UPDATE OF project_title, chat_title ON public.conversations
    FOR EACH ROW
    WHEN (new.project_title IS DISTINCT FROM old.project_title
        OR new.chat_title IS DISTINCT FROM old.chat_title)
    EXECUTE FUNCTION public.sammy_clear_changed_display();
CREATE TRIGGER history_conversation AFTER INSERT OR DELETE
    OR UPDATE OF project_title, chat_title, family_display_title, pinned, archived, sidebar_read_at ON
    public.conversations
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER revoke_thread_titles AFTER UPDATE OF archived, private_google_title ON public.conversations
    FOR EACH ROW
    WHEN (new.archived OR new.private_google_title)
    EXECUTE FUNCTION public.sammy_revoke_call_titles();
CREATE TRIGGER saved_title AFTER UPDATE OF project_title, family_display_title ON public.conversations
    FOR EACH ROW
    WHEN (old.project_title IS DISTINCT FROM new.project_title
        OR old.family_display_title IS DISTINCT FROM new.family_display_title)
    EXECUTE FUNCTION public.sammy_saved_change();

CREATE TRIGGER capture_failed_project BEFORE UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (new.workspace_turn AND new.status = 'failed' AND (old.status IN ('pending', 'running')))
    EXECUTE FUNCTION public.sammy_project_failed();
CREATE TRIGGER clear_changed_answer BEFORE UPDATE OF answer, question ON public.turns
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_clear_changed_display();
CREATE TRIGGER clear_terminal_preview BEFORE UPDATE ON public.turns
    FOR EACH ROW
    WHEN (new.reply_preview IS NOT NULL AND (new.status NOT IN ('pending', 'running')))
    EXECUTE FUNCTION public.sammy_clear_terminal_preview();
CREATE TRIGGER clear_turn_location BEFORE UPDATE OF status ON public.turns
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_clear_turn_location();
CREATE TRIGGER finish_browser_turn_job AFTER UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (old.status <> new.status AND (new.status IN ('complete', 'cancelled', 'failed')))
    EXECUTE FUNCTION public.sammy_finish_browser_turn_job();
CREATE TRIGGER history_stream AFTER UPDATE OF reply_preview, reply_withdrawn_at, voice_note ON public.turns
    FOR EACH ROW
    WHEN (old.reply_preview IS DISTINCT FROM new.reply_preview
        OR old.reply_withdrawn_at IS DISTINCT FROM new.reply_withdrawn_at
        OR old.voice_note IS DISTINCT FROM new.voice_note)
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER history_turn AFTER INSERT OR DELETE
    OR UPDATE OF conversation_id, created_at, answered_at, project_failed_at, steers_turn_id, origin_turn_id,
    status, question, answer, family_display_question, family_display_answer, project_brief, project_phase,
    project_failure, workspace_turn, location_state, note_item_id, tool_outcomes, tool_sources ON public.turns
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER index_saved_delivery AFTER UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (new.status = 'complete' AND old.status <> 'complete' AND new.workspace_turn)
    EXECUTE FUNCTION public.sammy_index_version();
CREATE TRIGGER managed_history_forgotten AFTER DELETE ON public.turns
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_invalidate_managed_state();
CREATE TRIGGER managed_private_turn_done AFTER UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (old.status <> new.status AND new.private_google
        AND (new.status IN ('complete', 'cancelled', 'failed')))
    EXECUTE FUNCTION public.sammy_retire_private_context();
CREATE TRIGGER managed_turn_done AFTER UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (old.status <> new.status AND (new.status IN ('complete', 'cancelled', 'failed')))
    EXECUTE FUNCTION public.sammy_invalidate_managed_state();
CREATE TRIGGER remember_project_failure AFTER UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (new.status = 'failed' AND old.status IS DISTINCT FROM new.status AND new.origin_turn_id IS NOT NULL)
    EXECUTE FUNCTION public.sammy_mark_project_failure();
CREATE TRIGGER saved_publication AFTER UPDATE OF status, answered_at, reply_withdrawn_at ON public.turns
    FOR EACH ROW
    WHEN (old.status IS DISTINCT FROM new.status OR old.answered_at IS DISTINCT FROM new.answered_at
        OR old.reply_withdrawn_at IS DISTINCT FROM new.reply_withdrawn_at)
    EXECUTE FUNCTION public.sammy_saved_change();
CREATE TRIGGER timestamp_project_end BEFORE UPDATE OF status ON public.turns
    FOR EACH ROW
    WHEN (new.origin_turn_id IS NOT NULL AND (new.status IN ('failed', 'cancelled'))
        AND (old.status IN ('pending', 'running')))
    EXECUTE FUNCTION public.sammy_timestamp_project_end();
CREATE TRIGGER title_answer AFTER UPDATE OF question, answer, status, family_display_question,
    family_display_answer, reply_withdrawn_at, private_google, memory_excluded, voice_note, context_revision
    ON public.turns
    FOR EACH ROW
    WHEN (new.voice_attempt_id IS NOT NULL AND (NOT new.voice_note
        OR NOT old.voice_note) AND (old.question IS DISTINCT FROM new.question
        OR old.answer IS DISTINCT FROM new.answer OR old.status IS DISTINCT FROM new.status
        OR old.family_display_question IS DISTINCT FROM new.family_display_question
        OR old.family_display_answer IS DISTINCT FROM new.family_display_answer
        OR old.reply_withdrawn_at IS DISTINCT FROM new.reply_withdrawn_at
        OR old.private_google IS DISTINCT FROM new.private_google
        OR old.memory_excluded IS DISTINCT FROM new.memory_excluded
        OR old.voice_note IS DISTINCT FROM new.voice_note
        OR old.context_revision IS DISTINCT FROM new.context_revision))
    EXECUTE FUNCTION public.sammy_call_source_changed();
CREATE TRIGGER title_answer_removed AFTER DELETE ON public.turns
    FOR EACH ROW
    WHEN (old.voice_attempt_id IS NOT NULL AND NOT old.voice_note)
    EXECUTE FUNCTION public.sammy_call_source_changed();

CREATE TRIGGER family_memory_legacy_sync AFTER DELETE OR UPDATE OF text ON public.family_memories
    FOR EACH ROW
    WHEN (old.legacy_key IS NOT NULL)
    EXECUTE FUNCTION public.sammy_forget_legacy_fact();
CREATE TRIGGER memory_changed AFTER INSERT OR DELETE
    OR UPDATE OF text, topic, terms, source, private_google ON public.family_memories
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_memory_changed();

CREATE TRIGGER clear_media_draft BEFORE UPDATE OF status ON public.family_items
    FOR EACH ROW
    WHEN (old.status = 'pending' AND new.status <> 'pending')
    EXECUTE FUNCTION public.sammy_clear_media_draft();
CREATE TRIGGER family_item_legacy_sync AFTER DELETE ON public.family_items
    FOR EACH ROW
    WHEN (old.legacy_source_id IS NOT NULL)
    EXECUTE FUNCTION public.sammy_forget_legacy_link();
CREATE TRIGGER history_item AFTER INSERT OR DELETE
    OR UPDATE OF title, status, note_source_turn_id ON public.family_items
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER history_item_saved AFTER UPDATE OF favorite, source_url ON public.family_items
    FOR EACH ROW
    WHEN (old.favorite IS DISTINCT FROM new.favorite OR old.source_url IS DISTINCT FROM new.source_url)
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER index_saved_media AFTER INSERT OR UPDATE OF status ON public.family_items
    FOR EACH ROW
    WHEN (new.status = 'ready' AND new.kind <> 'link')
    EXECUTE FUNCTION public.sammy_index_version();
CREATE TRIGGER record_generated_image AFTER UPDATE OF status ON public.family_items
    FOR EACH ROW
    WHEN (old.status = 'pending' AND new.status = 'ready'
        AND (new.kind IN ('image', 'pdf')) AND new.origin = 'generated')
    EXECUTE FUNCTION public.sammy_record_generated_image();
CREATE TRIGGER saved_item AFTER INSERT OR DELETE OR UPDATE OF title, description, body, url, source_url,
    origin, kind, status, favorite, created_at ON public.family_items
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_saved_change();
CREATE TRIGGER saved_preview_source BEFORE UPDATE OF status, media_object_key ON public.family_items
    FOR EACH ROW
    WHEN (new.status <> 'ready' OR old.status = 'ready'
        AND old.media_object_key IS DISTINCT FROM new.media_object_key)
    EXECUTE FUNCTION public.sammy_clear_source_preview();

CREATE TRIGGER chat_preview_source BEFORE UPDATE OF content, name, family_preview_approved,
    family_preview_review ON public.chat_files
    FOR EACH ROW
    WHEN (old.content IS DISTINCT FROM new.content
        OR old.name IS DISTINCT FROM new.name OR old.family_preview_approved IS DISTINCT FROM
        new.family_preview_approved OR old.family_preview_review IS DISTINCT FROM new.family_preview_review)
    EXECUTE FUNCTION public.sammy_clear_source_preview();
CREATE TRIGGER history_file AFTER INSERT OR DELETE
    OR UPDATE OF name, family_display_name, family_preview_approved ON public.chat_files
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER history_file_saved AFTER UPDATE OF favorite, hidden_from_saved ON public.chat_files
    FOR EACH ROW
    WHEN (old.favorite IS DISTINCT FROM new.favorite
        OR old.hidden_from_saved IS DISTINCT FROM new.hidden_from_saved)
    EXECUTE FUNCTION public.sammy_history_change();
CREATE TRIGGER index_saved_file AFTER INSERT OR UPDATE OF family_preview_approved ON public.chat_files
    FOR EACH ROW
    WHEN (new.output AND new.family_preview_approved)
    EXECUTE FUNCTION public.sammy_index_version();
CREATE TRIGGER saved_file AFTER INSERT OR DELETE OR UPDATE OF output, name, family_display_name,
    family_preview_approved, hidden_from_saved, favorite ON public.chat_files
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_saved_change();

CREATE TRIGGER revoke_binding_titles AFTER UPDATE OF revoked_at ON public.voice_bindings
    FOR EACH ROW
    WHEN (new.revoked_at IS NOT NULL AND old.revoked_at IS NULL)
    EXECUTE FUNCTION public.sammy_revoke_call_titles();

CREATE TRIGGER history_call AFTER INSERT OR UPDATE OF ended_at ON public.device_calls
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_device_history_change();
CREATE TRIGGER history_call_title AFTER UPDATE OF display_title ON public.device_calls
    FOR EACH ROW
    WHEN (old.display_title IS DISTINCT FROM new.display_title)
    EXECUTE FUNCTION public.sammy_device_history_change();

CREATE TRIGGER clear_speech_approval BEFORE UPDATE OF state, body ON public.device_call_messages
    FOR EACH ROW
    WHEN (old.reply_approved AND (old.state IS DISTINCT FROM new.state OR old.body IS DISTINCT FROM new.body))
    EXECUTE FUNCTION public.sammy_clear_speech_approval();
CREATE TRIGGER history_speech AFTER INSERT OR UPDATE OF body, state, member_display ON
    public.device_call_messages
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_device_history_change();
CREATE TRIGGER title_speech AFTER INSERT OR DELETE ON public.device_call_messages
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_call_source_changed();
CREATE TRIGGER title_speech_changed AFTER UPDATE OF body, member_display, state, reply_approved,
    reply_request_id, call_id ON public.device_call_messages
    FOR EACH ROW
    WHEN ((old.body IS DISTINCT FROM new.body OR old.member_display IS DISTINCT FROM new.member_display
        OR old.state IS DISTINCT FROM new.state OR old.reply_approved IS DISTINCT FROM new.reply_approved
        OR old.reply_request_id IS DISTINCT FROM new.reply_request_id
        OR old.call_id IS DISTINCT FROM new.call_id)
        AND (new.state <> 'streaming' OR old.state <> 'streaming'))
    EXECUTE FUNCTION public.sammy_call_source_changed();

CREATE TRIGGER title_reservation AFTER DELETE OR UPDATE OF call_id, call_message_id, binding_id,
    context_revision, client_turn_id ON public.voice_attempts
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_call_source_changed();

CREATE TRIGGER managed_session_retirement AFTER DELETE ON public.managed_sessions
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_retire_managed_session();

CREATE TRIGGER hand_off_browser_turn_job AFTER INSERT ON public.workspace_jobs
    FOR EACH ROW
    EXECUTE FUNCTION public.sammy_finish_browser_turn_job();

-- Row-level security
-- ------------------
-- Policies are grouped with the tables they protect. Only the migration owner bypasses these policies in normal operation.

ALTER TABLE public.households ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_household ON public.households FOR SELECT
    USING (
        (EXISTS (SELECT 1
           FROM public.memberships m
          WHERE m.household_id = households.id))
    );
CREATE POLICY sammy_household_admin_update ON public.households FOR UPDATE
    USING (public.sammy_admin_of(id))
    WITH CHECK (public.sammy_admin_of(id));

ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY family_member_insert ON public.memberships FOR INSERT
    WITH CHECK (
        role = 'member' AND profile_id = public.sammy_profile() AND public.sammy_admin_of(household_id)
    );
CREATE POLICY sammy_membership ON public.memberships FOR SELECT
    USING (user_id = public.sammy_owner() OR public.sammy_admin_of(household_id));

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY family_profile_delete ON public.profiles FOR DELETE
    USING (id = public.sammy_profile() AND public.sammy_admin_of(household_id));
CREATE POLICY sammy_profile_insert ON public.profiles FOR INSERT
    WITH CHECK (public.sammy_profile() IS NULL AND public.sammy_admin_of(household_id));
CREATE POLICY sammy_profile_read ON public.profiles FOR SELECT
    USING (
        (public.sammy_profile() IS NULL OR id = public.sammy_profile())
            AND (public.sammy_owner() IS NULL AND id = public.sammy_profile()
            OR (EXISTS (SELECT 1
           FROM public.memberships m
          WHERE m.user_id = public.sammy_owner() AND m.household_id = profiles.household_id
            AND (m.role = 'owner' OR m.profile_id = profiles.id))))
    );
CREATE POLICY sammy_profile_update ON public.profiles FOR UPDATE
    USING (
        id = public.sammy_profile() AND (public.sammy_owner() IS NULL OR (EXISTS (SELECT 1
           FROM public.memberships m
          WHERE m.user_id = public.sammy_owner() AND m.household_id = profiles.household_id
            AND (m.role = 'owner' OR m.profile_id = profiles.id))))
    )
    WITH CHECK (
        id = public.sammy_profile() AND (public.sammy_owner() IS NULL OR (EXISTS (SELECT 1
           FROM public.memberships m
          WHERE m.user_id = public.sammy_owner() AND m.household_id = profiles.household_id
            AND (m.role = 'owner' OR m.profile_id = profiles.id))))
    );

ALTER TABLE public.profile_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY profile_links_read ON public.profile_links FOR SELECT
    USING (
        (EXISTS (SELECT
           FROM public.profiles
          WHERE profiles.id = profile_links.profile_id))
    );

ALTER TABLE public.household_model_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY household_model_admin ON public.household_model_settings
    USING (public.sammy_admin_of(household_id))
    WITH CHECK (public.sammy_admin_of(household_id));

ALTER TABLE public.household_billing ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_billing_owner ON public.household_billing FOR SELECT
    USING (public.sammy_admin_of(household_id));
CREATE POLICY sammy_billing_owner_insert ON public.household_billing FOR INSERT
    WITH CHECK (public.sammy_admin_of(household_id));
CREATE POLICY sammy_billing_owner_update ON public.household_billing FOR UPDATE
    USING (public.sammy_admin_of(household_id))
    WITH CHECK (public.sammy_admin_of(household_id));
CREATE POLICY sammy_billing_worker ON public.household_billing
    USING (household_id::text = current_setting('sammy.billing_household', true))
    WITH CHECK (household_id::text = current_setting('sammy.billing_household', true));

ALTER TABLE public.profile_usage_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_usage_insert ON public.profile_usage_events FOR INSERT
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));
CREATE POLICY sammy_usage_read ON public.profile_usage_events FOR SELECT
    USING (
        (EXISTS (SELECT 1
           FROM public.profiles p
          WHERE p.id = profile_usage_events.profile_id AND public.sammy_admin_of(p.household_id)))
    );

ALTER TABLE public.history_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY history_revision_read ON public.history_revisions FOR SELECT
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_admin_delete_conversation ON public.conversations AS RESTRICTIVE FOR DELETE
    USING (
        (EXISTS (SELECT 1
           FROM public.profiles p
          WHERE p.id = conversations.profile_id AND public.sammy_admin_of(p.household_id)))
    );
CREATE POLICY sammy_profile_rows ON public.conversations
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.turns ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_profile_rows ON public.turns
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (
        profile_id = ((SELECT public.sammy_visible_profile()))
            AND (voice_attempt_id IS NULL OR (EXISTS (SELECT 1
           FROM public.voice_attempts a
             JOIN public.voice_bindings b ON b.id = a.binding_id
          WHERE a.id = turns.voice_attempt_id AND b.profile_id = turns.profile_id
            AND b.conversation_id = turns.conversation_id)))
    );

ALTER TABLE public.browser_turn_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY browser_turn_jobs_profile ON public.browser_turn_jobs
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (
        profile_id = ((SELECT public.sammy_visible_profile())) AND (EXISTS (SELECT 1
           FROM public.turns t
          WHERE t.id = browser_turn_jobs.turn_id AND t.profile_id = browser_turn_jobs.profile_id
            AND t.voice_attempt_id IS NULL AND t.origin_turn_id IS NULL
            AND t.status = 'running'))
    );

ALTER TABLE public.project_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_review_owner ON public.project_reviews FOR SELECT
    USING (
        profile_id = ((SELECT public.sammy_visible_profile())) AND (EXISTS (SELECT
           FROM public.profiles p
             JOIN public.turns t ON t.profile_id = p.id
          WHERE p.id = project_reviews.profile_id AND t.id = project_reviews.turn_id
            AND public.sammy_admin_of(p.household_id)
            AND p.context_revision = t.context_revision
            AND NOT t.private_google))
    );
CREATE POLICY project_review_worker ON public.project_reviews FOR INSERT
    WITH CHECK (
        profile_id = ((SELECT public.sammy_visible_profile()))
            AND current_setting('sammy.workspace_worker', true) = 'on'
            AND (EXISTS (SELECT
           FROM public.workspace_jobs j
          WHERE j.turn_id = project_reviews.turn_id
            AND j.profile_id = project_reviews.profile_id
            AND j.phase = 'working' AND NOT j.native_private_google))
    );

ALTER TABLE public.reply_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY reply_owner_rate ON public.reply_reviews FOR UPDATE
    USING (public.sammy_review_access(profile_id, turn_id, message_id, created_at));
CREATE POLICY reply_owner_read ON public.reply_reviews FOR SELECT
    USING (public.sammy_review_access(profile_id, turn_id, message_id, created_at));
CREATE POLICY reply_record ON public.reply_reviews FOR INSERT
    WITH CHECK (
        public.sammy_owner() IS NULL AND profile_id = ((SELECT public.sammy_visible_profile()))
            AND ((EXISTS (SELECT
           FROM public.turns t
             JOIN public.profiles p ON p.id = t.profile_id
          WHERE t.id = reply_reviews.turn_id AND t.profile_id = reply_reviews.profile_id
            AND t.context_revision = p.context_revision
            AND NOT t.private_google AND t.reply_withdrawn_at IS NOT NULL))
            OR (EXISTS (SELECT
           FROM public.device_call_messages m
             JOIN public.device_calls c ON c.id = m.call_id
             JOIN public.profiles p ON p.id = c.profile_id
          WHERE m.id = reply_reviews.message_id AND c.profile_id = reply_reviews.profile_id
            AND c.context_revision = p.context_revision
            AND m.role = 'assistant' AND m.state = 'withdrawn')))
    );

ALTER TABLE public.approved_facts ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_profile_rows ON public.approved_facts
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.family_memories ENABLE ROW LEVEL SECURITY;
CREATE POLICY family_memory_access ON public.family_memories
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.saved_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_profile_rows ON public.saved_items
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.family_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY family_item_access ON public.family_items
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.chat_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_file_scope ON public.chat_files
    USING (profile_id = public.sammy_visible_profile())
    WITH CHECK (profile_id = public.sammy_visible_profile());

ALTER TABLE public.saved_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY version_scope ON public.saved_versions
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.media_upload_cleanup ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_upload_profile ON public.media_upload_cleanup
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.voice_bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_owner_binding_lookup ON public.voice_bindings FOR SELECT
    USING (
        public.sammy_owner() IS NOT NULL AND id::text = current_setting('sammy.lookup_binding', true)
            AND (EXISTS (SELECT 1
           FROM public.profiles p
          WHERE p.id = voice_bindings.profile_id))
    );
CREATE POLICY sammy_profile_rows ON public.voice_bindings
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.device_pairings ENABLE ROW LEVEL SECURITY;
CREATE POLICY sammy_pairing_approve ON public.device_pairings FOR UPDATE
    USING (
        public.sammy_owner() IS NOT NULL AND profile_id IS NULL
            AND code_hash = decode(current_setting('sammy.code_hash', true), 'hex')
    )
    WITH CHECK (
        profile_id = ((SELECT public.sammy_visible_profile()))
            AND approved_by = public.sammy_owner()
            AND code_hash = decode(current_setting('sammy.code_hash', true), 'hex')
    );
CREATE POLICY sammy_pairing_claim ON public.device_pairings FOR UPDATE
    USING (poll_hash = decode(current_setting('sammy.poll_hash', true), 'hex'))
    WITH CHECK (
        poll_hash = decode(current_setting('sammy.poll_hash', true), 'hex')
            AND (profile_id IS NULL OR profile_id = ((SELECT public.sammy_visible_profile())))
            AND (binding_id IS NULL OR (EXISTS (SELECT 1
           FROM public.voice_bindings b
          WHERE b.id = device_pairings.binding_id AND b.profile_id = device_pairings.profile_id)))
    );
CREATE POLICY sammy_pairing_read ON public.device_pairings FOR SELECT
    USING (
        poll_hash = decode(current_setting('sammy.poll_hash', true), 'hex')
            OR public.sammy_owner() IS NOT NULL AND code_hash = decode(current_setting('sammy.code_hash',
            true), 'hex') AND (profile_id IS NULL OR profile_id = ((SELECT public.sammy_visible_profile())))
    );
CREATE POLICY sammy_pairing_start ON public.device_pairings FOR INSERT
    WITH CHECK (
        profile_id IS NULL AND approved_by IS NULL
            AND binding_id IS NULL AND claimed_at IS NULL
            AND poll_hash = decode(current_setting('sammy.poll_hash', true), 'hex')
    );

ALTER TABLE public.device_calls ENABLE ROW LEVEL SECURITY;
CREATE POLICY device_call_profile ON public.device_calls
    USING (profile_id = ((SELECT public.sammy_visible_profile())))
    WITH CHECK (
        profile_id = ((SELECT public.sammy_visible_profile())) AND (EXISTS (SELECT 1
           FROM public.voice_bindings b
          WHERE b.id = device_calls.binding_id AND b.profile_id = device_calls.profile_id
            AND b.conversation_id = device_calls.conversation_id))
    );

ALTER TABLE public.device_call_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY device_call_message_profile ON public.device_call_messages
    USING (
        (EXISTS (SELECT 1
           FROM public.device_calls c
          WHERE c.id = device_call_messages.call_id))
    );

ALTER TABLE public.voice_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY call_reservation ON public.voice_attempts AS RESTRICTIVE
    USING (true)
    WITH CHECK (
        call_id IS NULL OR (EXISTS (SELECT
           FROM public.device_calls c
          WHERE c.id = voice_attempts.call_id AND c.binding_id = voice_attempts.binding_id
            AND c.context_revision = voice_attempts.context_revision))
    );
CREATE POLICY sammy_attempt ON public.voice_attempts
    USING (
        (EXISTS (SELECT 1
           FROM public.voice_bindings b
          WHERE b.id = voice_attempts.binding_id AND b.profile_id = ((SELECT
            public.sammy_visible_profile()))))
    )
    WITH CHECK (
        (EXISTS (SELECT 1
           FROM public.voice_bindings b
          WHERE b.id = voice_attempts.binding_id AND b.profile_id = ((SELECT
            public.sammy_visible_profile()))))
    );

ALTER TABLE public.profile_agents ENABLE ROW LEVEL SECURITY;
CREATE POLICY profile_agents_web ON public.profile_agents
    USING (
        public.sammy_admin_of(household_id) OR profile_id = ((SELECT public.sammy_visible_profile()))
            AND desired = 'active'
    )
    WITH CHECK (public.sammy_admin_of(household_id));
CREATE POLICY profile_agents_worker ON public.profile_agents
    USING (current_setting('sammy.lifecycle', true) = 'worker')
    WITH CHECK (current_setting('sammy.lifecycle', true) = 'worker');

ALTER TABLE public.managed_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY managed_session_scope ON public.managed_sessions
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.managed_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY managed_run_scope ON public.managed_runs
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.managed_session_cleanup ENABLE ROW LEVEL SECURITY;
CREATE POLICY managed_cleanup_worker ON public.managed_session_cleanup
    USING (current_setting('sammy.lifecycle', true) = 'worker');

ALTER TABLE public.workspace_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_enqueue ON public.workspace_jobs FOR INSERT
    WITH CHECK (
        profile_id = public.sammy_visible_profile() AND (EXISTS (SELECT 1
           FROM public.turns
          WHERE turns.id = workspace_jobs.turn_id AND turns.profile_id = workspace_jobs.profile_id
            AND turns.workspace_turn))
    );
CREATE POLICY workspace_worker ON public.workspace_jobs
    USING (
        current_setting('sammy.workspace_worker', true) = 'on'
            AND (NOT asset_input OR current_setting('sammy.asset_worker', true) = 'on')
            AND (NOT saved_followup OR current_setting('sammy.saved_followup_worker', true) = 'on')
            AND (worker_version = 1 OR worker_version = 2
            AND current_setting('sammy.worker_version', true) = '2')
    );

ALTER TABLE public.google_workspace_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY google_connection_scope ON public.google_workspace_connections
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.google_workspace_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY google_workspace_account_scope ON public.google_workspace_accounts
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

ALTER TABLE public.google_workspace_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY google_action_scope ON public.google_workspace_actions
    USING (profile_id = ((SELECT public.sammy_visible_profile())));

-- Restrict function execution
-- ---------------------------
-- infra/runtime-grants.sql grants selected entry points to the application role.

REVOKE ALL ON FUNCTION public.sammy_admin_of(target uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_alert_zone() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_call_request_key(call_id uuid, message_id uuid, selection boolean) FROM
    PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_call_source_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_change_profile_tools() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_check_profile_details() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_claim_image() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_claim_image(asset_tools boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_claim_image(asset_tools boolean, supported integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_claim_media_cleanup() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_clear_media_draft() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_clear_speech_approval() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_create_main_chat() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_delete_project_version(file_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_device_history_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_device_profile(token_digest bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_billing_connections() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_browser_turns() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_browser_turns(asset_tools boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_browser_turns(supported integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_browser_turns(asset_tools boolean, saved_followups boolean) FROM
    PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_call_title() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_due_memory(automatic boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_expire_device_calls() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_expire_google_workspace_actions() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_expire_pairings() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_expire_reply_reviews() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_finish_browser_turn_job() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_finish_media_cleanup(p_key text, p_claim uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_has_images(p uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_history_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_household_models() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_index_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_inherit_household_tools() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_invalidate_managed_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_memory_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_memory_settings() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_pending_google_approvals() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_project_failed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_quiet_now(target uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_quiet_window() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_record_generated_image() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_reserve_profile_link() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_retire_managed_session() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_retire_private_context() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_review_access(member uuid, turn uuid, speech uuid, recorded timestamp with
    time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_revoke_call_titles() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_revoke_pdfs_for_profile(profile uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_revoke_pending_pdfs() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sammy_saved_change() FROM PUBLIC;
