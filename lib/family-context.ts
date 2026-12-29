import {
  enrollmentColumns,
  installation,
  profileFeatures,
  restrictToInstallation,
  type Enrollment,
  type Installation,
} from "./installation";
import { selectedModel, type ModelSettings } from "./household-models";
import { configForModel } from "./managed-config";
import { ProjectWorkerDetached } from "./project-worker-lease";
import { withPreferences, type Preferences } from "./instruction-preferences";
import { projectAcceptance } from "./project-status";
import { googleApprovalReceiptId } from "./google-approval-card";
import { mediaAnswer } from "./media-status";
import { memoryContext } from "./memory-store";
import {
  memberProfile,
  conversationProfileColumns,
  profileTimeZone,
  profileGuidance,
  type ConversationProfile,
} from "./profile-identity";
import { memberTime } from "./member-time";
import { recentCallSpeech, recentProjectFiles } from "./device-thread-context";
import { browserMessages } from "./browser-messages";
import { recentReplies } from "./note-reference";
import { assetToolDescriptions, photoEditDescription } from "./tool-choice";
import { assetDetails, canUseAsset, findAsset, recentAssets } from "./revisable-assets";
import type { AssetRef } from "./asset-reference";
import { conversationArtwork } from "./saved-artwork";
import { chatToolDescriptions, generatedImagePromptGuide } from "./tool-choice";
import { projectChoices } from "./chat-history";
import { projectThreadContext } from "./project-context";
import { recordedForecast } from "./weather-source";
import { readFile } from "node:fs/promises";
import type { ConversationMode } from "./conversation-mode";
import type { PoolClient } from "pg";
import { setProfileScope } from "./db-scope";
import { transaction } from "./db";
import { googleToolCatalog } from "./google-workspace";
import { profileToolAvailability } from "./family-content";
import type { ToolSource } from "./family-tools";

// Both the dispatcher and the Harness callback use the same voice lease.
import { familySexualContentRule, familyStoryGuidance } from "./family-publication-policy";

export const managedVoiceIsLive = `t.voice_attempt_id IS NULL OR EXISTS (
  SELECT 1 FROM voice_attempts a JOIN voice_bindings b ON b.id = a.binding_id
  WHERE a.id = t.voice_attempt_id AND a.state = 'dispatched' AND a.deadline > now()
  AND a.context_revision = t.context_revision AND b.profile_id = t.profile_id
  AND b.conversation_id = t.conversation_id AND b.revoked_at IS NULL AND b.expires_at > now()
)`;

// Only package files are process-wide. The caller supplies active owner
// preferences from the same transaction as the admitted turn or call.
const protectedCharacter =
  "Never invent personal facts, experiences or shared memories. Never use guilt, ask for secrecy or encourage exclusivity or dependence. Keep it PG for everyone.";
let personality: Promise<string> | undefined;
export async function sammyPersonality(preferences?: Preferences) {
  const stock = await (personality ??= readFile("agent/household/personality.txt", "utf8").then((text) =>
    [
      text.trimEnd(),
      protectedCharacter,
      profileGuidance,
      "Use the latest localTime directly when relevant. Skip unsolicited time checks and reminders.",
      familyStoryGuidance,
      familySexualContentRule,
    ].join("\n"),
  ));
  return withPreferences(stock, preferences);
}

let decisionInstructions: Promise<string> | undefined;
export async function sammyDecisionInstructions(preferences?: Preferences) {
  const [persona, decisions] = await Promise.all([
    sammyPersonality(preferences),
    (decisionInstructions ??= readFile("agent/household/decision-instructions.txt", "utf8")),
  ]);
  return persona + "\n" + decisions.trimEnd();
}

export type Scope = {
  id: string;
  profileId: string;
  sessionId: string;
  browserClaim?: string;
  projectLease?: string;
};
export type Turn = {
  services?: Installation;
  access_epoch: number;
  location_revision: number;
  allow_weather: boolean;
  allow_location: boolean;
  allow_google: boolean;
  memberProfile?: ReturnType<typeof memberProfile>;
  asset_ref?: AssetRef | null;
  asset_root?: AssetRef | null;
  google_member_id?: string | null;
  private_google: boolean;
  steered?: boolean;
  offsets?: number[];
  read_only?: boolean;
  project_discussion_for?: string | null;
  tool_outcomes: { tool: string; outcome: string; key?: string }[];
  question: string;
  conversation_id: string;
  context_revision: number;
  weather_units: string;
  use_current_location: boolean;
  location_state: "ready" | "requested" | "finished" | null;
  weather_default_city: import("./weather-location").WeatherCity | null;
  weather_lat: number | null;
  weather_lon: number | null;
  memory_enabled: boolean;
  memory_excluded: boolean;
  memory_edited_at?: Date | null;
  allow_workspace: boolean;
  is_main: boolean;
  archived: boolean;
  project_title: string | null;
  project_brief?: string | null;
  local_date: string;
  local_time?: string;
  requested_output: string | null;
  origin_turn_id: string | null;
  workspace_turn: boolean;
  allow_web: boolean;
  allow_images: boolean;
  tool_sources: ToolSource[];
  voice: boolean;
  device_alerts?: boolean;
  conversation_mode: ConversationMode;
  voice_speed: number;
  voice_preset: import("./voice-presets").VoicePreset;
};

// A missing operator setting pauses an authorized worker. A stopped turn or
// revoked grant must still take the normal cancellation path.
export class ProjectServiceUnavailable extends ProjectWorkerDetached {}

export async function liveTurn(client: PoolClient, scope: Scope, purpose: "check" | "conversation" = "check") {
  await setProfileScope(client, scope.profileId);
  // Use the same lock order as profile updates, forget, disconnect and deletion.
  // Only Sammy's own decisions need identity. Reuse the lock read, leaving
  // tools, publication checks and project workers on the minimal projection.
  const conversation = purpose === "conversation";
  const p = await client.query<ConversationProfile>(
    `SELECT context_revision${conversation ? "," + conversationProfileColumns : ""}
     FROM profiles p WHERE p.id=$1 FOR UPDATE`,
    [scope.profileId],
  );
  if (!p.rowCount) return null;
  const { rows } = await client.query<
    Turn &
      Enrollment & {
        models: ModelSettings;
        bound_config?: string | null;
        deadline: Date;
        reply_withdrawn_at: Date | null;
      }
  >(
    `SELECT t.deadline,t.reply_withdrawn_at,t.question,t.project_discussion_for,t.browser_steer_ids IS NOT NULL AS steered,
    t.browser_message_offsets AS offsets, EXISTS (SELECT FROM browser_turn_jobs b
      WHERE b.profile_id=t.profile_id AND b.turn_id=t.id AND b.worker_version=4) AS read_only,t.asset_ref,t.asset_root,t.google_member_id,t.project_brief,t.conversation_id,t.context_revision,t.workspace_turn,t.weather_lat,t.weather_lon,c.is_main,c.archived,t.memory_excluded,
    CASE WHEN c.private_google_title AND c.project_title IS NOT NULL THEN 'Project' ELSE c.project_title END AS project_title,t.origin_turn_id,
    t.requested_output,t.private_google,
    ${conversation ? "" : `to_char(t.created_at AT TIME ZONE ${profileTimeZone},'YYYY-MM-DD') AS local_date,`}
    p.use_current_location,t.location_state,nullif(p.memory_edited_at,'-infinity') AS memory_edited_at,
    t.tool_sources,t.tool_outcomes,t.device_alerts,t.voice_attempt_id IS NOT NULL AS voice,p.conversation_mode,p.voice_preset,p.voice_speed,p.weather_units,p.weather_default_city,p.memory_enabled,p.location_revision,p.access_epoch,${profileFeatures},
    ${
      scope.projectLease
        ? `(SELECT s.config_id FROM managed_sessions s
      WHERE s.profile_id=t.profile_id AND s.slot=t.id AND s.project_turn_id=t.id
        AND s.context_revision=t.context_revision) AS bound_config,`
        : ""
    }
    coalesce(t.model_settings,public.sammy_household_models()) AS models,${enrollmentColumns}
    FROM turns t JOIN profiles p ON p.id=t.profile_id JOIN conversations c ON c.id=t.conversation_id WHERE t.id=$1 AND t.profile_id=$2 AND t.session_id=$3
    AND t.context_revision=p.context_revision AND t.status='running' AND t.deadline>clock_timestamp()
    AND (${managedVoiceIsLive}) AND ($4::uuid IS NULL OR EXISTS (
      SELECT 1 FROM browser_turn_jobs j WHERE j.turn_id=t.id AND j.profile_id=t.profile_id AND j.claim_token=$4
    )) FOR UPDATE OF t`,
    [scope.id, scope.profileId, scope.sessionId, scope.browserClaim ?? null],
  );
  const turn = rows[0];
  if (turn) {
    turn.services = installation(turn.models, turn);
    // Check stored permission before installation narrows the capability list.
    // A replacement mapping must never redirect an accepted session.
    if (
      scope.projectLease &&
      turn.workspace_turn &&
      turn.conversation_mode === "managed" &&
      turn.allow_workspace
    ) {
      if (
        !turn.services.workspace.ready ||
        (turn.bound_config &&
          configForModel("project", selectedModel(turn.models, "project")) !== turn.bound_config)
      )
        throw new ProjectServiceUnavailable();
    }
    restrictToInstallation(turn, turn.services);
    if (!turn.allow_google) turn.google_member_id = null;
    if (!turn.allow_weather && !turn.allow_location) turn.weather_default_city = null;
  }
  if (turn && conversation) {
    const profile = p.rows[0];
    const { localDate, localTime } = memberTime(profile.zone, profile.instant);
    turn.local_date = localDate;
    if (!turn.origin_turn_id) {
      turn.memberProfile = memberProfile(profile, localDate);
      turn.local_time = localTime;
    }
  }
  return turn ?? null;
}

type AccessContext = Partial<Pick<Turn, "services" | "allow_weather" | "allow_location" | "allow_google">>;
export type ContextTurn = AccessContext &
  Pick<
    Turn,
    | "memberProfile"
    | "local_time"
    | "question"
    | "voice"
    | "use_current_location"
    | "weather_default_city"
    | "device_alerts"
    | "conversation_id"
    | "context_revision"
    | "memory_enabled"
    | "memory_edited_at"
    | "allow_web"
    | "allow_images"
  > & {
    offsets?: number[];
    read_only?: boolean;
    project_discussion_for?: string | null;
    asset_ref?: AssetRef | null;
    google_member_id?: string | null;
    private_google?: boolean;
    local_date?: string;
    allow_workspace?: boolean;
    is_main?: boolean;
    archived?: boolean;
    project_title?: string | null;
    workspace_turn?: boolean;
    conversation_mode?: ConversationMode;
    origin_turn_id?: string | null;
  };

type ToolContext = AccessContext &
  Pick<
    ContextTurn,
    | "voice"
    | "device_alerts"
    | "conversation_id"
    | "context_revision"
    | "memory_enabled"
    | "allow_web"
    | "allow_images"
    | "allow_workspace"
    | "google_member_id"
    | "private_google"
    | "origin_turn_id"
  > & { tool_outcomes?: Turn["tool_outcomes"] };

async function hasPrivateGoogleContext(client: PoolClient, profileId: string, turn: ToolContext) {
  return (
    turn.allow_google &&
    !turn.voice &&
    turn.google_member_id &&
    Boolean(
      (
        await client.query(
          `SELECT 1 FROM turns WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3
      AND google_member_id=$4 AND private_google AND status='complete' AND reply_withdrawn_at IS NULL AND family_display_answer IS NOT NULL LIMIT 1`,
          [profileId, turn.conversation_id, turn.context_revision, turn.google_member_id],
        )
      ).rowCount,
    )
  );
}

export function privateGoogleContext(scope: Scope, openHistory = false) {
  return transaction(async (client) => {
    const turn = await liveTurn(client, scope, "conversation");
    if (!turn || turn.voice || !turn.allow_google || !turn.google_member_id || turn.origin_turn_id) return;
    if (!turn.private_google) {
      if (!openHistory || !(await hasPrivateGoogleContext(client, scope.profileId, turn))) return;
      await client.query("UPDATE turns SET private_google=true WHERE id=$1", [scope.id]);
    }
    return { ...(await familyContext(client, scope, { ...turn, private_google: true })), isMain: turn.is_main };
  });
}

export function restrictPdfImages(turn: Pick<ToolContext, "origin_turn_id" | "tool_outcomes">) {
  return !!turn.origin_turn_id && turn.tool_outcomes?.some((r) => r.tool === "pdf_image_limit");
}

export async function familyToolsAvailable(client: PoolClient, profileId: string, turn: ToolContext) {
  const services = turn.services ?? installation();
  const tools = profileToolAvailability(services);
  const workspace = Boolean(turn.allow_workspace);
  const newImages = !restrictPdfImages(turn);
  const google = await googleToolCatalog(
    client,
    profileId,
    turn.allow_google ? turn.google_member_id : undefined,
    workspace && !turn.private_google && !turn.origin_turn_id,
  );
  const capabilities = {
    ...(google.delegateDecks && { projectSlides: true }),
    ...tools,
    weather: tools.weather && Boolean(turn.allow_weather),
    location: tools.location && Boolean(turn.allow_location),
    workspace: !turn.voice && workspace,
    project: workspace,
    projectInternet: Boolean(workspace && turn.allow_web),
    deviceAlerts: Boolean(turn.voice && turn.device_alerts),
    pdf: tools.pdf && workspace,
    search: tools.search && turn.allow_web,
    read: tools.search && turn.allow_web,
    webImages: newImages && tools.webImages && turn.allow_web,
    images: newImages && tools.images && turn.allow_images,
    ...(newImages &&
      turn.allow_images &&
      !turn.origin_turn_id &&
      !turn.private_google &&
      services.photo.ready && { generativePhotoEdits: true }),
    ...(newImages && tools.images && turn.allow_images ? { generatedImagePromptGuide } : {}),
    memory: turn.memory_enabled && !turn.origin_turn_id,
  };
  const chatTools: Record<string, string> = {
    ...chatToolDescriptions(capabilities),
    ...google.tools,
  };
  if (turn.private_google) {
    return {
      workspace: false,
      capabilities: {
        ...capabilities,
        workspace: false,
        project: false,
        projectInternet: false,
        deviceAlerts: false,
        pdf: false,
        search: false,
        read: false,
        webImages: false,
        images: false,
        notes: false,
        weather: false,
        location: false,
        memory: false,
        generatedImagePromptGuide: undefined,
      },
      tools: Object.fromEntries(Object.entries(chatTools).filter(([kind]) => kind === "google_action")),
    };
  }
  if (turn.origin_turn_id) {
    // The helper can see both the family catalog and its own tool schemas.
    // Avoid offering the primary chat's quick print route as a second output.
    if (chatTools.note)
      chatTools.note = "Separate Markdown note only on request. Quote the member in saveRequest.";
    if (chatTools.recipe)
      chatTools.recipe = "Separate recipe note only on request. Quote the member in saveRequest.";
    if (chatTools.pdf)
      chatTools.pdf =
        "Additional simple PDF only on request with saveRequest. For the project file use submit_result.";
  }
  if (!turn.origin_turn_id && (await hasPrivateGoogleContext(client, profileId, turn)))
    chatTools.private_context =
      "Continue a follow-up that depends on an earlier private Google reply. Choose this without arguments before deciding how to answer. For an unrelated new request, use the ordinary tools.";
  if (!turn.origin_turn_id) {
    if (workspace || capabilities.images) {
      const { asset_search, asset_inspect, asset_versions } = assetToolDescriptions;
      Object.assign(chatTools, { asset_search, asset_inspect, asset_versions });
      if (capabilities.images) chatTools.edit_photo = photoEditDescription(!!capabilities.generativePhotoEdits);
      if (capabilities.pdf) chatTools.edit_pdf = assetToolDescriptions.edit_pdf;
    }
    chatTools.recall_search =
      "Find published replies here or notes in Saved. Use scope history when asked what the member said before, across their chats and calls. For history always send alternatives too. Use a space-separated list of synonyms, everyday verbs and concrete names in that category. The member may have said only the name or described a habit. Each word can match. Never use the search terms as evidence. Use scope memories for current saved facts by name or topic. Keep historical statements separate from current facts." +
      (workspace ? " Scope games finds delivered games by title, character or mechanic." : "");
    chatTools.recall_read =
      "Read the match by id and record kind. For memory, check its source when asked why.";
  }
  return { workspace, capabilities, tools: chatTools };
}

export async function familyContext(
  client: PoolClient,
  scope: Pick<Scope, "profileId"> & Partial<Pick<Scope, "id">>,
  turn: ContextTurn,
) {
  const history = await recentReplies(client, scope.profileId, turn);
  const { rows: failedTurns } = await client.query<{
    question: string;
    time: Date;
    tool_outcomes: Turn["tool_outcomes"];
  }>(
    `SELECT coalesce(family_display_question,question) AS question,created_at AS time,tool_outcomes FROM turns WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3
     AND status='failed' AND project_discussion_for IS NULL AND NOT private_google AND reply_withdrawn_at IS NULL ORDER BY created_at DESC LIMIT 3`,
    [scope.profileId, turn.conversation_id, turn.context_revision],
  );
  const canUseMemory = turn.memory_enabled && !turn.private_google && !turn.origin_turn_id;
  const facts = canUseMemory ? await memoryContext(client, scope.profileId, turn.question) : [];
  const {
    workspace,
    capabilities,
    tools: chatTools,
  } = await familyToolsAvailable(client, scope.profileId, turn);
  const projects =
    workspace && !turn.private_google
      ? await projectChoices(client, scope.profileId, turn.conversation_id, turn.context_revision)
      : [];
  const projectContext =
    workspace && turn.project_title && !turn.private_google
      ? await projectThreadContext(client, scope.profileId, turn, scope.id)
      : undefined;
  if (projectContext && googleApprovalReceiptId(projectContext.latestReviewedAnswer ?? null))
    projectContext.latestReviewedAnswer = undefined;
  const messages = browserMessages(turn.question, turn.offsets);
  const discussion = turn.read_only;
  if (
    !turn.private_google &&
    !turn.origin_turn_id &&
    history.some((row) => row.media_status?.status === "pending")
  )
    chatTools.cancel_media = "Stop a pending image or PDF when asked. Use that exact replyId from history.";
  const projectRequest =
    turn.conversation_mode === "managed" && turn.workspace_turn && !turn.origin_turn_id && scope.id && workspace
      ? {
          useFiles: true,
          attachments: (
            await client.query<{ name: string }>(
              "SELECT name FROM chat_files WHERE profile_id=$1 AND turn_id=$2 AND NOT output ORDER BY position,id LIMIT 4",
              [scope.profileId, scope.id],
            )
          ).rows.map((file) => file.name),
        }
      : undefined;
  const area = {
    profileId: scope.profileId,
    turnId: scope.id,
    revision: turn.context_revision,
    selectedRef: turn.asset_ref,
  };
  const canUseAssetContext = !discussion && !turn.private_google && !turn.origin_turn_id;
  const attached =
    canUseAssetContext && turn.asset_ref ? await findAsset(client, area, turn.asset_ref) : undefined;
  return {
    ...(canUseAssetContext &&
      turn.asset_ref && {
        selectedAsset:
          attached && canUseAsset(turn, attached.kind) ? assetDetails(attached) : { unavailable: true },
      }),
    ...(canUseAssetContext &&
      (workspace || turn.allow_images) && {
        recentAssets: await recentAssets(client, area, turn.conversation_id, workspace),
      }),
    question: turn.question,
    ...(messages && { messages }),
    ...(turn.memberProfile && !turn.origin_turn_id && { memberProfile: turn.memberProfile }),
    privateGoogle: Boolean(turn.private_google),
    localDate: turn.local_date,
    ...(turn.local_time && { localTime: turn.local_time }),
    ...(projectRequest && { projectRequest }),
    savedArtwork:
      !discussion && workspace && turn.allow_images
        ? await conversationArtwork(client, scope.profileId, turn)
        : [],
    projects,
    ...(turn.is_main &&
      !turn.private_google && {
        recentCallSpeech: await recentCallSpeech(
          client,
          scope.profileId,
          turn.conversation_id,
          turn.context_revision,
        ),
      }),
    ...(turn.is_main &&
      workspace &&
      !turn.private_google && {
        recentProjectFiles: await recentProjectFiles(client, scope.profileId, turn.context_revision),
      }),
    ...(projectContext && { projectContext }),
    currentProject:
      turn.project_title && !turn.archived ? { id: turn.conversation_id, title: turn.project_title } : null,
    voice: turn.voice,
    locationSettings: {
      currentLocationEnabled: !turn.voice && turn.use_current_location,
      homeCitySaved: Boolean(turn.weather_default_city),
    },
    // A selected page is not an exhaustive inventory of what is saved.
    ...(facts[0]?.total > facts.length && { savedFactCount: facts[0].total }),
    facts: facts.map(({ id, text, asOf }) => ({ id, text, ...(asOf && { asOf }) })),
    ...(canUseMemory && turn.memory_edited_at && { memoryEditedAt: turn.memory_edited_at }),
    history: history
      .filter((item) => !googleApprovalReceiptId(item.answer))
      .map((item) => ({
        replyId: item.id,
        ...(item.time && { time: item.time }),
        ...(item.pending && { pending: true }),
        ...(item.note_item_id ? { savedNote: item.note_title ?? null } : {}),
        question: item.question,
        ...(item.workspace_turn ? { workedWithFiles: true } : {}),
        ...(item.media_status && { mediaStatus: item.media_status }),
        answer:
          item.handoff && !item.tool_outcomes.some((r) => r.tool === "project" && "acknowledged" in r)
            ? projectAcceptance(projects.find((p) => p.id === item.handoff)?.title)
            : mediaAnswer(item.answer, item.media_status, item.media_receipt),
        toolOutcomes: item.tool_outcomes.map(({ tool, outcome }) => ({
          tool,
          outcome: mediaAnswer(outcome, item.media_status, item.media_receipt),
        })),
        forecast: recordedForecast(item.tool_sources),
        sources: item.tool_sources.map((s) => ({ title: s.title, url: s.url })),
      })),
    failedTurns: failedTurns.map((row) => ({
      question: row.question,
      time: row.time,
      outcomes: row.tool_outcomes.map(({ tool, outcome }) => ({ tool, outcome })),
    })),
    permissions: {
      web: !turn.private_google && turn.allow_web,
      images: !turn.private_google && turn.allow_images,
      projects: !turn.private_google && turn.allow_workspace,
    },
    capabilities: discussion
      ? {
          ...capabilities,
          workspace: false,
          project: false,
          projectInternet: false,
          projectSlides: false,
          deviceAlerts: false,
          search: false,
          read: false,
          images: false,
          generativePhotoEdits: false,
          webImages: false,
          notes: false,
          memory: false,
          pdf: false,
          weather: false,
          location: false,
          generatedImagePromptGuide: undefined,
        }
      : capabilities,
    chatTools: discussion ? ({} as Record<string, string>) : chatTools,
  };
}
