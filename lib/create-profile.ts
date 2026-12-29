import { transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { uuid, type HouseholdActor } from "./household";
import { features } from "./household-access";
import { conflictNotice, ownerSettings, parseProfileRules } from "./household-settings";
import { createMember, validPassword, validUsername } from "./profile-account";
import { readProfileDetails } from "./profile-identity";

const value = (form: FormData, key: string) => String(form.get(key) ?? "");
export const usernameValue = (form: FormData) => value(form, "username").trim().toLowerCase();

export function validName(name: string) {
  return !!name && [...name].length <= 32 && !/\p{Cc}/u.test(name);
}

// Apply parental choices in the same transaction as the login. A duplicate
// form recovers its receipt without creating a new profile or changing rules.
export async function provisionProfile(
  actor: HouseholdActor,
  form: FormData,
): Promise<{ id: string | null } | { error: string }> {
  if (actor.role !== "owner") return { error: "Only owners can add profiles." };
  const name = value(form, "name").trim().normalize("NFC");
  const color = value(form, "color") || "#2175be";
  const username = usernameValue(form);
  const password = value(form, "password");
  const requestId = value(form, "requestId");
  if (!validName(name) || !/^#[\da-f]{6}$/i.test(color) || !uuid.test(requestId)) {
    return { error: "Check the profile name and color." };
  }
  if (!validUsername(username))
    return { error: "Use 3–32 letters, numbers, periods, underscores, or hyphens for the username." };
  if (!validPassword(password)) return { error: "Use a password between 12 and 128 characters." };
  const details = readProfileDetails(form);
  if (typeof details === "string") return { error: details };
  return transaction(async (client) => {
    const settings = await ownerSettings(client, actor, true);
    if (!settings) return { error: "Profile creation is unavailable." };
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [actor.householdId + requestId]);
    const previous = await client.query(
      `SELECT id AS profile_id,'active' AS desired FROM profiles WHERE household_id=$1 AND create_request_id=$2
       UNION ALL SELECT profile_id,desired FROM profile_agents WHERE household_id=$1 AND request_id=$2`,
      [actor.householdId, requestId],
    );
    if (previous.rowCount)
      return { id: previous.rows[0].desired === "active" ? (previous.rows[0].profile_id as string) : null };
    if (form.get("settingsRevision") !== String(settings.settings_revision)) return { error: conflictNotice };
    if (form.get("confirmZone") !== settings.time_zone)
      return { error: "Confirm the time zone and memory setting." };
    const rules = parseProfileRules(form, settings);
    if (typeof rules === "string") return { error: rules };
    const { start, end, memory, choices, streamNotes } = rules;
    const flags = features.map((id) => "permit_" + id).join(",");
    const slots = features.map((_, i) => "$" + (i + 14)).join(",");
    const values = [
      actor.householdId,
      name,
      color,
      requestId,
      details.preferredName,
      details.genderOrPronouns,
      details.birthday,
      details.ageBand,
      memory !== "off",
      memory === "automatic",
      start,
      end,
      streamNotes,
      ...choices,
    ];
    const profile = (
      await client.query<{ id: string }>(
        `INSERT INTO profiles(household_id,name,color,create_request_id,preferred_name,gender_or_pronouns,birthday,age_band,memory_enabled,allow_auto_memory,
        quiet_start,quiet_end,stream_notes,${flags})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,${slots}) RETURNING id`,
        values,
      )
    ).rows[0].id;
    await setProfileScope(client, profile, actor.userId);
    await createMember(client, actor.householdId, profile, name, username, password);
    return { id: profile };
  });
}
