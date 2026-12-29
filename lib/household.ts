import type { Allowed } from "./household-access";
import type { ModelSettings } from "./household-models";
import {
  enrollmentColumns,
  installation,
  profileFeatures,
  restrictToInstallation,
  type Enrollment,
} from "./installation";
import type { ConversationMode } from "./conversation-mode";
import type { PoolClient } from "pg";
import { getAuth } from "./auth";
import { scopedDb, setProfileScope } from "./db-scope";
import type { WeatherCity } from "./weather-location";

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export type HouseholdActor = {
  userId: string;
  role: "owner" | "member";
  profileId: string | null;
  householdId: string;
};

export async function householdActor(headers: Headers): Promise<HouseholdActor | null> {
  const session = await getAuth().api.getSession({ headers });
  if (!session) return null;
  const userId = session.user.id;
  const result = await scopedDb("", userId).query<HouseholdActor>(
    `SELECT user_id AS "userId", role, profile_id AS "profileId", household_id AS "householdId"
     FROM memberships WHERE user_id=$1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

export async function ownerId(headers: Headers) {
  const actor = await householdActor(headers);
  return actor?.role === "owner" ? actor.userId : null;
}

export async function lockProfile(client: PoolClient, userId: string, profileId: string) {
  await setProfileScope(client, profileId, userId);
  const result = await client.query(
    `SELECT p.id, p.name, p.context_revision, p.conversation_mode, p.profile_slug, p.use_current_location, p.weather_default_city,
       p.location_revision, p.access_epoch, ${profileFeatures}, public.sammy_household_models() AS models, ${enrollmentColumns} FROM profiles p
     JOIN memberships m ON m.household_id = p.household_id
     WHERE m.user_id = $1 AND (m.role = 'owner' OR m.profile_id=p.id) AND p.id = $2 FOR UPDATE OF p`,
    [userId, profileId],
  );
  if (!result.rowCount) throw new Error("Profile unavailable.");
  const row = result.rows[0] as Allowed &
    Enrollment & {
      models: ModelSettings;
      location_revision: number;
      access_epoch: number;
      id: string;
      name: string;
      context_revision: number;
      conversation_mode: ConversationMode;
      allow_workspace: boolean;
      profile_slug: string | null;
      use_current_location: boolean;
      weather_default_city: WeatherCity | null;
    };
  const services = installation(row.models, row);
  const { models, gateway, workspace, ...profile } = restrictToInstallation(row, services);
  return { ...profile, chatReady: services.chat.ready, memoryReady: services.memory.ready };
}

// The caller has already scoped the transaction to the signed-in actor and profile.
export async function profileMemberId(client: PoolClient, profileId: string, lock = false) {
  const {
    rows: [member],
  } = await client.query<{ user_id: string }>(
    `
    SELECT m.user_id FROM profiles p JOIN memberships m ON m.profile_id=p.id AND m.role='member'
    WHERE p.id=$1 ${lock ? "FOR UPDATE OF p" : ""}`,
    [profileId],
  );
  return member?.user_id;
}

// Legacy full-context reset, retained for testing older project revisions.
// Ordinary memory edits and removals never reset the conversation.
export async function invalidateProfileContext(client: PoolClient, profileId: string, forgotten: string) {
  const {
    rows: [profile],
  } = await client.query<{ context_revision: number }>(
    "UPDATE profiles SET context_revision = context_revision + 1 WHERE id = $1 RETURNING context_revision",
    [profileId],
  );
  await client.query(
    "UPDATE turns SET status = 'cancelled' WHERE profile_id = $1 AND status IN ('pending','running')",
    [profileId],
  );
  await client.query(
    `UPDATE turns t SET retained_asset_revision=$2
    WHERE t.profile_id=$1 AND (t.context_revision=$2-1 OR t.retained_asset_revision=$2-1)
      AND t.status='complete' AND NOT t.private_google AND t.reply_withdrawn_at IS NULL
      AND NOT t.project_game_draft
      AND (EXISTS (SELECT FROM chat_files f WHERE f.profile_id=t.profile_id AND f.turn_id=t.id
        AND f.output AND f.family_preview_approved)
        OR EXISTS (SELECT FROM family_items i WHERE i.profile_id=t.profile_id AND i.id=t.id
          AND i.status='ready' AND NOT i.private_google))
      AND (t.project_checkpoint IS NULL OR position(convert_to($3,'UTF8') IN t.project_checkpoint)=0)`,
    [profileId, profile.context_revision, forgotten],
  );
}
