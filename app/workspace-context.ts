import { profileToolAvailability } from "../lib/family-content";
import { profileViewVersion } from "../lib/profile-view-version";
import { profileTimeZone } from "../lib/profile-identity";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { enrollmentColumns, installation, profileFeatures, restrictToInstallation } from "../lib/installation";
import { scopedDb } from "../lib/db-scope";
import { householdActor, uuid } from "../lib/household";
import type { HouseholdProfile } from "./household-panels";

export type WorkspaceQuery = {
  chats?: string;
  profile?: string;
  section?: string;
  ruleProfile?: string;
  conversation?: string;
  view?: string;
  notice?: string;
  kind?: string;
  explore?: string;
  historyPage?: string;
  messagePage?: string;
};

// The page and its metadata resolve the same authorized profile once per request.
export const workspaceContext = cache(
  async (slug: string | undefined, requestedProfile: string | undefined) => {
    if (
      slug !== undefined &&
      (!/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/iu.test(slug) ||
        ["api", "sign-in", "cdn-cgi"].includes(slug.toLowerCase()))
    )
      notFound();
    const requestHeaders = await headers();
    const actor = requestHeaders.has("cookie") ? await householdActor(requestHeaders) : null;
    if (!actor) return null;
    if (actor.role === "owner" && slug === undefined && !requestedProfile) return { actor, profile: undefined };
    const id = requestedProfile || actor.profileId;
    if (!slug && id && !uuid.test(id)) notFound();
    const {
      rows: [profile],
    } = await scopedDb("", actor.userId).query<HouseholdProfile>(
      `SELECT ${profileViewVersion} AS view_version,id,name,profile_slug,picture_version,(profile_slug IS NULL OR profile_slug IS DISTINCT FROM public.sammy_profile_slug(name)) AS review_name,color,
       ${profileTimeZone} AS time_zone,weather_units,location_revision,stream_notes,use_current_location,weather_default_city,avatar_preset,voice_preset,voice_speed,conversation_mode,alternate_voice,${profileFeatures},memory_enabled,allow_auto_memory
     FROM profiles p WHERE ${slug ? "id IN (SELECT profile_id FROM profile_links WHERE slug=$1) OR profile_slug=$1" : "id=$1::uuid"} LIMIT 1`,
      [slug?.toLowerCase() ?? id],
    );
    if ((slug !== undefined || requestedProfile) && !profile) notFound();
    if (profile) {
      const {
        rows: [state],
      } = await scopedDb(profile.id, actor.userId).query(
        `SELECT public.sammy_household_models() AS models, ${enrollmentColumns},
        EXISTS (SELECT FROM google_workspace_accounts WHERE profile_id=$1) AS google_linked`,
        [profile.id],
      );
      const services = installation(state.models, state);
      restrictToInstallation(profile, services);
      profile.stream_notes = Boolean(
        profile.stream_notes && profile.allow_devices && services.streamNotes.ready,
      );
      profile.chat_ready = services.chat.ready;
      profile.toolAvailability = profileToolAvailability(services);
      profile.google_linked = state.google_linked;
    }
    return { actor, profile };
  },
);

export async function workspaceMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ slug?: string }>;
  searchParams: Promise<WorkspaceQuery>;
}): Promise<Metadata> {
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const profile = (await workspaceContext(slug, slug ? undefined : query.profile))?.profile;
  if (!profile) return {};
  const avatar = profile.avatar_preset;
  return {
    icons: {
      icon: { url: `/avatars/${avatar}.png`, sizes: "144x144", type: "image/png" },
      apple: { url: `/sammy-icons/${avatar}/192.png`, sizes: "192x192", type: "image/png" },
    },
    manifest: `/api/profile-manifest?profile=${profile.id}&avatar=${avatar}`,
  };
}
