import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { lockProfile, type HouseholdActor, uuid } from "./household";
import {
  features,
  type Allowed,
  type MemoryMode,
  type ProfileChoices,
  memoryChoice,
  profileChoices,
} from "./household-access";
import {
  adminModelRoles,
  imageModelChoices,
  modelJobs,
  selectedImageChoice,
  selectedModel,
  type ModelSettings,
} from "./household-models";
import {
  enrollmentColumns,
  householdFeatures,
  installation,
  profileRestrictions,
  type Enrollment,
  type Installation,
} from "./installation";
import { reviewWindows } from "./review-retention";
import { modelOptionAvailable } from "./managed-config";

type Configuration = Allowed &
  Enrollment & {
    display_name: string | null;
    support_contact: string | null;
    privacy_url: string | null;
    time_zone: string;
    settings_revision: number;
    reply_review_days: number;
    confirmed_at: Date | null;
    models: ModelSettings;
  };
export type OwnerSettings = Configuration & { services: Installation };
export type Rules = ProfileChoices & {
  rules_revision: number;
  stream_notes: boolean;
  quiet_start: string | null;
  quiet_end: string | null;
  memory_enabled: boolean;
  allow_auto_memory: boolean;
};

export async function ownerSettings(client: PoolClient, actor: HouseholdActor, lock = false) {
  if (actor.role !== "owner") return;
  await setProfileScope(client, "", actor.userId);
  // Lock before reading provider preferences. A model save may be waiting
  // for this same row, and a stale editor must never switch the payer.
  if (lock) {
    const row = await client.query(
      "SELECT FROM households WHERE id=$1 AND public.sammy_admin_of(id) FOR UPDATE",
      [actor.householdId],
    );
    if (!row.rowCount) return;
  }
  const {
    rows: [row],
  } = await client.query<Configuration>(
    `SELECT h.display_name,h.support_contact,h.privacy_url,h.time_zone,h.settings_revision,h.reply_review_days,h.confirmed_at,
      ${householdFeatures}, ${enrollmentColumns}, coalesce(s.models,'{}') AS models
     FROM households h LEFT JOIN household_model_settings s ON h.id=s.household_id
     WHERE h.id=$1 AND public.sammy_admin_of(h.id)`,
    [actor.householdId],
  );
  if (row) return { ...row, services: installation(row.models, row) };
}

export function readOwnerSettings(actor: HouseholdActor) {
  return transaction((client) => ownerSettings(client, actor));
}

async function readRules(client: PoolClient, profile: string) {
  return (
    await client.query<Rules>(
      `SELECT p.quiet_start::text,p.quiet_end::text,p.rules_revision,p.stream_notes,p.memory_enabled,p.allow_auto_memory,
      ${profileRestrictions} FROM profiles p WHERE id=$1 AND public.sammy_admin_of(p.household_id)`,
      [profile],
    )
  ).rows[0];
}

export function profileRules(actor: HouseholdActor, profile: string) {
  return transaction(async (client) => {
    if (actor.role !== "owner" || !uuid.test(profile)) return;
    await setProfileScope(client, profile, actor.userId);
    return readRules(client, profile);
  });
}

export const conflictNotice =
  "Settings changed in another tab. Reload and check the new settings before saving.";
const unavailable = "These settings are unavailable.";
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const matches = (form: FormData, key: string, expected: number) =>
  form.getAll(key).length === 1 && form.get(key) === String(expected);

export function readMemoryChoice(
  form: FormData,
  services: Installation,
  previous?: MemoryMode,
): MemoryMode | undefined {
  const next = form.get("memory");
  if (form.getAll("memory").length !== 1) return;
  if (
    next === "off" ||
    (next === "manual" && (previous === next || services.memory.ready)) ||
    (next === "automatic" && (previous === next || services.automatic.ready))
  )
    return next;
}

// An incomplete submission must not silently revoke a device, account or job.
function toggle(form: FormData, name: string) {
  const values = form.getAll(name);
  if (values.length !== 1) return;
  if (values[0] === "on") return true;
  if (values[0] === "off") return false;
}

export function parseProfileRules(form: FormData, settings: OwnerSettings, previous?: Rules) {
  const memory = readMemoryChoice(form, settings.services, previous && memoryChoice(previous));
  if (!memory) return "Choose an available memory setting.";
  const enabled = toggle(form, "quiet");
  const streamNotes = toggle(form, "streamNotes");
  if (enabled === undefined || streamNotes === undefined) return "Check quiet hours and note transcription.";
  const start = String(form.get("start") ?? "");
  const end = String(form.get("end") ?? "");
  if (enabled && (!clock.test(start) || !clock.test(end) || start === end))
    return "Choose different start and end times for quiet hours.";
  const choices = features.map((id) => toggle(form, "permit_" + id));
  if (choices.includes(undefined)) return "Choose Follow household or Block for each tool.";
  if (
    streamNotes &&
    !previous?.stream_notes &&
    (form.get("permit_devices") !== "on" || !settings.allow_devices || !settings.services.streamNotes.ready)
  )
    return "Enable handheld voice and check live note transcription with your operator first.";
  return { start: enabled ? start : null, end: enabled ? end : null, memory, choices, streamNotes };
}

async function changeRules(client: PoolClient, actor: HouseholdActor, settings: OwnerSettings, form: FormData) {
  const profile = form.get("profile");
  if (typeof profile !== "string" || !uuid.test(profile)) return unavailable;
  if (!(await readRules(client, profile))) return unavailable;
  await lockProfile(client, actor.userId, profile);
  const previous = await readRules(client, profile);
  if (!previous || !matches(form, "rulesRevision", previous.rules_revision)) return conflictNotice;
  const rules = parseProfileRules(form, settings, previous);
  if (typeof rules === "string") return rules;
  const { start, end, memory, choices, streamNotes } = rules;
  const fields = features.map((feature, index) => `permit_${feature}=$${index + 7}`);
  await client.query(
    `UPDATE profiles SET quiet_start=$2::time,quiet_end=$3::time,memory_enabled=$4,allow_auto_memory=$5,stream_notes=$6,
      ${fields.join(",")} WHERE id=$1`,
    [profile, start, end, memory !== "off", memory === "automatic", streamNotes, ...choices],
  );
}

// A profile can be added or its restrictions changed without advancing
// settings_revision. Check the same list shown to the owner under the household lock.
async function toolAudience(client: PoolClient, household: string) {
  const { rows } = await client.query<ProfileChoices & { id: string; name: string }>(
    `SELECT p.id,p.name,${profileRestrictions} FROM profiles p
      WHERE p.household_id=$1 AND public.sammy_admin_of(p.household_id) ORDER BY p.name,p.id`,
    [household],
  );
  const members = rows.map((row) => ({ id: row.id, name: row.name, choices: profileChoices(row) }));
  const version = createHash("sha256").update(JSON.stringify(members)).digest("hex");
  return { members, version };
}

export function readToolAudience(actor: HouseholdActor) {
  return transaction(async (client) => {
    if (actor.role !== "owner") throw new Error("Household admin required");
    await setProfileScope(client, "", actor.userId);
    return toolAudience(client, actor.householdId);
  });
}

async function changeTools(client: PoolClient, settings: OwnerSettings, household: string, form: FormData) {
  const fields = features.map((id, i) => `allow_${id}=$${i + 2}`);
  const choices = features.map((id) => toggle(form, id));
  if (choices.includes(undefined)) return "Choose a setting for every tool.";
  if (
    form.getAll("audience").length !== 1 ||
    form.get("audience") !== (await toolAudience(client, household)).version
  )
    return conflictNotice;
  const missing = features.find(
    (id, i) => choices[i] && !settings[`allow_${id}`] && !settings.services[id].ready,
  );
  if (missing) return "This service needs setup. Check Connection details before turning it on.";
  await client.query(`UPDATE households SET ${fields.join(",")} WHERE id=$1`, [household, ...choices]);
}

export function readModelChoices(
  form: FormData,
  previous: ModelSettings,
  env = process.env,
): ModelSettings | string {
  // A browser can omit a selected disabled option. Preserve that exact
  // choice, even if setup has since become incomplete. Never fall back to
  // another provider or require access to a disabled optional feature.
  const settings: ModelSettings = { ...previous };
  const pair = form.get("image-model");
  if (form.getAll("image-model").length > 1) return "Choose a supported image model.";
  if (pair !== null && pair !== selectedImageChoice(previous)) {
    const image = imageModelChoices.find((option) => option.value === pair);
    if (!image) return "Choose a supported image model.";
    if (!modelOptionAvailable("image", image.image, env)) return "The selected image model needs setup.";
    if (
      image.imageEdit !== selectedModel(previous, "imageEdit") &&
      !modelOptionAvailable("imageEdit", image.imageEdit, env)
    )
      return "Generative edits need an OpenAI connection.";
    settings.image = image.image;
    settings.imageEdit = image.imageEdit;
  }
  for (const role of adminModelRoles) {
    const model = form.get(role);
    if (model === null) continue;
    if (form.getAll(role).length > 1 || typeof model !== "string" || !modelJobs[role].options.includes(model))
      return "Choose an available model for " + modelJobs[role].label + ".";
    if (selectedModel(previous, role) === model) continue;
    if (!modelOptionAvailable(role, model, env)) return modelJobs[role].label + " needs setup.";
    settings[role] = model;
  }
  return settings;
}

function singleLine(value: FormDataEntryValue | null, max: number) {
  if (typeof value !== "string" || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return;
  const text = value.trim().normalize("NFC");
  if (text.length <= max) return text || null;
}

async function changeMemberHelp(client: PoolClient, household: string, form: FormData) {
  const name = singleLine(form.get("displayName"), 64);
  const contact = singleLine(form.get("contact"), 160);
  const link = singleLine(form.get("privacyUrl"), 512);
  if (name === undefined || contact === undefined) return "Check the household name and contact details.";
  try {
    if (link === undefined) throw new Error();
    if (link) {
      const url = new URL(link);
      if (!link.startsWith("https://") || url.username || url.password) throw new Error();
    }
  } catch {
    return "Use an HTTPS privacy link without sign-in details or leave it blank.";
  }
  await client.query(`UPDATE households SET display_name=$2,support_contact=$3,privacy_url=$4 WHERE id=$1`, [
    household,
    name,
    contact,
    link,
  ]);
}

async function changeTimeZone(client: PoolClient, household: string, form: FormData) {
  const zone = String(form.get("timeZone") ?? "").trim();
  try {
    if (zone !== "UTC" && !/^[A-Za-z_]+(?:\/[A-Za-z_0-9+-]+)+$/.test(zone)) throw new Error();
    new Intl.DateTimeFormat("en", { timeZone: zone });
    if (!(await client.query("SELECT FROM pg_timezone_names WHERE name=$1", [zone])).rowCount)
      throw new Error();
  } catch {
    return "Choose a time zone supported by both the app and the database.";
  }
  await client.query("UPDATE households SET time_zone=$2,confirmed_at=clock_timestamp() WHERE id=$1", [
    household,
    zone,
  ]);
}

export function changeSettings(
  actor: HouseholdActor,
  section: "rules" | "tools" | "timeZone" | "help" | "models" | "retention",
  form: FormData,
) {
  return transaction(async (client) => {
    const settings = await ownerSettings(client, actor, true);
    if (!settings) return unavailable;
    if (!matches(form, "settingsRevision", settings.settings_revision)) return conflictNotice;
    switch (section) {
      case "rules":
        return changeRules(client, actor, settings, form);
      case "tools":
        return changeTools(client, settings, actor.householdId, form);
      case "timeZone":
        return changeTimeZone(client, actor.householdId, form);
      case "help":
        return changeMemberHelp(client, actor.householdId, form);
      case "retention": {
        const days = reviewWindows.find((value) => matches(form, "reviewDays", value));
        if (days === undefined) return "Choose Off, 7 days, 30 days or 90 days.";
        if (days === settings.reply_review_days) return;
        if (days < settings.reply_review_days && !matches(form, "confirmRetention", days))
          return "Confirm permanent deletion before shortening review history for this household.";
        await client.query("UPDATE households SET reply_review_days=$2 WHERE id=$1", [actor.householdId, days]);
        return;
      }
      case "models": {
        const models = readModelChoices(form, settings.models);
        if (typeof models === "string") return models;
        await client.query(
          `INSERT INTO household_model_settings(household_id,models) VALUES($1,$2)
           ON CONFLICT(household_id) DO UPDATE SET models=excluded.models`,
          [actor.householdId, JSON.stringify(models)],
        );
      }
    }
  });
}
