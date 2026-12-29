import { gameTurnGuidance } from "./handheld/device-game-turn";
import { boardGames } from "./handheld/device-games";
import { liveStartup } from "./handheld/live-startup";
import { transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { familyToolsAvailable, sammyDecisionInstructions, sammyPersonality } from "./family-context";
import { uuid, type HouseholdActor } from "./household";
import { cleanGuidance, guidanceLimit, preferenceLine } from "./instruction-preferences";
import { projectInstructions } from "./managed-project";
import { primaryInput, type PrimaryRequest } from "./managed-primary-context";
import { ownerSettings } from "./household-settings";
import { restrictToInstallation } from "./installation";
import { activePreferences } from "./owner-instructions";

export const surfaces = ["chat", "note", "live", "delegation", "project"] as const;
export type Surface = (typeof surfaces)[number];
export type Preview = {
  system: string;
  guidance?: { start: number; end: number };
  tools: string[];
  enabled: boolean;
  example: string;
};

const sampleId = "00000000-0000-4000-8000-000000000000";
const memberProfile = { name: "River" };
const question = "Why do we see the Moon during the day?";

/**
 * Only permission bits and owner guidance may come from this installation.
 * Never assemble a real member context and try to scrub it after the fact.
 * A household preview starts with no profile restrictions or Google consent.
 */
export async function previewInstructions(
  actor: HouseholdActor,
  profile: string | null,
  draft: string,
  surface: Surface,
): Promise<Preview | undefined> {
  if (actor.role !== "owner" || (profile !== null && !uuid.test(profile)) || !surfaces.includes(surface))
    return;
  const text = cleanGuidance(draft, guidanceLimit(profile !== null));
  if (text === undefined) return;
  return transaction(async (client) => {
    const owner = await ownerSettings(client, actor);
    if (!owner) return;
    const { services } = owner;
    await setProfileScope(client, profile ?? "", actor.userId);
    const {
      rows: [settings],
    } = await client.query(
      profile
        ? `SELECT allow_web,allow_images,allow_workspace,allow_devices,allow_location,allow_weather,memory_enabled
           FROM profiles WHERE id=$2 AND household_id=$1 AND public.sammy_admin_of(household_id)`
        : `SELECT allow_web,allow_images,allow_workspace,allow_devices,allow_location,allow_weather,false AS memory_enabled
           FROM households WHERE id=$1 AND public.sammy_admin_of(id)`,
      profile ? [actor.householdId, profile] : [actor.householdId],
    );
    if (!settings) return;
    restrictToInstallation(settings, services);
    const preferences = profile
      ? { shared: (await activePreferences(client)).shared, personal: text }
      : { shared: text, personal: "" };
    if (surface === "project") {
      return {
        system: projectInstructions(null),
        tools: [],
        enabled: settings.allow_workspace,
        example:
          "Make a one-page guide to the Moon. The helper receives a separate assignment and its own tool list.",
      };
    }
    const voice = surface !== "chat";
    const turn = {
      ...settings,
      services,
      voice,
      conversation_id: sampleId,
      context_revision: 0,
      device_alerts: voice,
      google_member_id: null,
      private_google: false,
      memory_enabled: Boolean(settings.memory_enabled),
      allow_web: Boolean(settings.allow_web),
      allow_images: Boolean(settings.allow_images),
    };
    const { tools: chatTools, capabilities } = await familyToolsAvailable(client, sampleId, turn);
    const tools = [...Object.keys(chatTools), ...(capabilities.project ? ["project"] : [])];
    const enabled = voice ? Boolean(settings.allow_devices) : services.chat.ready;
    const example = "River asks “" + question + "”";
    function preview(system: string): Preview {
      // Mark only the exact owner line present in the built instructions.
      const line = preferenceLine(preferences);
      const index = line ? system.indexOf("\n" + line + "\n") : -1;
      const guidance = index < 0 ? undefined : { start: index + 1, end: index + 1 + line.length };
      return { system, guidance, tools, enabled, example };
    }
    if (surface === "live") {
      const { session } = liveStartup(
        await sammyPersonality(preferences),
        JSON.stringify({ memberProfile, tools }),
        "balanced",
        100,
      );
      return preview(session.instructions);
    }
    const request: PrimaryRequest = {
      finishResearch: false,
      research: [],
      handheldInteraction:
        surface === "note" ? "device-note" : surface === "delegation" ? "device-call" : undefined,
      conversation: {
        isMain: true,
        voice,
        question,
        memberProfile,
        privateGoogle: false,
        localDate: undefined,
        chatTools,
        capabilities,
        failedTurns: [],
        savedArtwork: [],
        projects: [],
        currentProject: null,
        facts: [],
        history: [],
        locationSettings: { currentLocationEnabled: false, homeCitySaved: false },
        permissions: { web: turn.allow_web, images: turn.allow_images, projects: turn.allow_workspace },
      },
    };
    const game = surface === "note" ? gameTurnGuidance(boardGames, boardGames, true) : undefined;
    const input = primaryInput(
      await sammyDecisionInstructions(preferences),
      request,
      game?.instructions,
      game?.deviceActions,
    );
    if (capabilities.workspace) tools.push("workspace");
    if (game) tools.push(...game.deviceActions);
    return preview([input.instructions, input.contract].join("\n"));
  });
}
