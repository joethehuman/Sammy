"use server";

import { refresh } from "next/cache";
import { stopBrowserWork } from "../lib/stop-work";
import { replyControllers } from "../lib/turn-preview";
import { reviewFamilyPublication } from "../lib/family-publication";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { transaction } from "../lib/db";
import { householdActor, lockProfile, uuid } from "../lib/household";
import { householdUrl } from "../lib/household-controls";
import { locationSuggestions, updateLocation } from "../lib/location-settings";
import { finishLocation } from "../lib/turn-location";
import { avatarPresets, parseVoiceSpeed, profileVoices } from "../lib/voice-presets";
import { weatherPointFromForm } from "../lib/browser-weather";
import { sendBrowserTurn } from "../lib/send-browser-turn";

function field(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

async function identity(form: FormData) {
  const actor = await householdActor(await headers());
  if (!actor) redirect("/");
  const profileId = field(form, "profile");
  if (!uuid.test(profileId)) throw new Error("Invalid profile.");
  return { userId: actor.userId, role: actor.role, profileId };
}

export async function openConversation(form: FormData) {
  const { userId, profileId } = await identity(form);
  return transaction(async (client) => {
    const profile = await lockProfile(client, userId, profileId);
    const {
      rows: [thread],
    } = await client.query<{ id: string }>("INSERT INTO conversations (profile_id) VALUES ($1) RETURNING id", [
      profileId,
    ]);
    return householdUrl(profile, "chat", { conversation: thread.id });
  });
}

export async function saveProfile(form: FormData) {
  const { userId, profileId, role } = await identity(form);
  const voice = form.has("voicePreset") ? field(form, "voicePreset") : null;
  const editingSpeed = form.has("voiceSpeed");
  if (editingSpeed && role !== "owner") throw new Error("Household admin required.");
  const speed = parseVoiceSpeed(field(form, "voiceSpeed"));
  const avatar = field(form, "avatarPreset");
  if (
    !avatarPresets.some(({ id }) => id === avatar) ||
    (voice !== null && !profileVoices("managed").some(({ id }) => id === voice)) ||
    (editingSpeed && (speed === null || voice === null))
  ) {
    return "Check Sammy’s voice and appearance and try again.";
  }
  await transaction(async (client) => {
    await lockProfile(client, userId, profileId);
    await client.query(
      `UPDATE profiles SET avatar_preset=$2, voice_preset=coalesce($3,voice_preset), voice_speed=coalesce($4,voice_speed)
       WHERE id=$1 AND (avatar_preset IS DISTINCT FROM $2
         OR voice_preset IS DISTINCT FROM coalesce($3,voice_preset)
         OR voice_speed IS DISTINCT FROM coalesce($4,voice_speed))`,
      [profileId, avatar, voice, speed],
    );
  });
  refresh();
}

export async function saveWeatherCity(form: FormData) {
  const { userId, profileId } = await identity(form);
  const error = await updateLocation(userId, profileId, form);
  if (error) return error;
  refresh();
}

export async function suggestHomeCities(profile: string, query: string, revision: number) {
  const actor = await householdActor(await headers());
  if (!actor || !uuid.test(profile) || (actor.role === "member" && actor.profileId !== profile)) return [];
  return locationSuggestions(actor.userId, profile, query, revision);
}

export async function submitBrowserLocation(form: FormData) {
  const { userId, profileId } = await identity(form);
  const id = field(form, "turn"),
    ticket = field(form, "ticket");
  if (!uuid.test(id) || !uuid.test(ticket)) return;
  await transaction(async (client) => {
    await lockProfile(client, userId, profileId);
    await finishLocation(client, profileId, id, ticket, weatherPointFromForm(form));
  });
}

export async function editSidebarChat(form: FormData) {
  const { userId, profileId } = await identity(form);
  const id = field(form, "conversation");
  const action = field(form, "operation");
  const title = field(form, "title").trim().normalize("NFC");
  if (!uuid.test(id)) return false;
  let reviewed = false;
  if (action === "rename") {
    if (!title || [...title].length > 80 || /\p{Cc}/u.test(title)) return false;
    const profile = await transaction((client) => lockProfile(client, userId, profileId));
    if (profile.conversation_mode === "managed") {
      if ((await reviewFamilyPublication(title, profileId)) !== "allowed") return false;
      reviewed = true;
    }
  }
  return transaction(async (client) => {
    const profile = await lockProfile(client, userId, profileId);
    const where = " WHERE profile_id=$1 AND id=$2 AND NOT is_main";
    if (action === "rename") {
      if (profile.conversation_mode === "managed" && !reviewed) return false;
      // Keep project receipts and conversation routing on the same name.
      return Boolean(
        (
          await client.query(
            `UPDATE conversations SET project_title=CASE WHEN project_title IS NOT NULL THEN $3 END,
         chat_title=CASE WHEN project_title IS NULL THEN $3 ELSE chat_title END,family_display_title=CASE WHEN $4 THEN $3 END` +
              where,
            [profileId, id, title, reviewed],
          )
        ).rowCount,
      );
    }
    if (action === "pin" || action === "unpin") {
      return Boolean(
        (
          await client.query("UPDATE conversations SET pinned=$3" + where + " AND NOT archived", [
            profileId,
            id,
            action === "pin",
          ])
        ).rowCount,
      );
    }
    if (action === "archive" || action === "restore") {
      return Boolean(
        (
          await client.query(
            "UPDATE conversations SET archived=$3, pinned=false" + where + " AND archived <> $3",
            [profileId, id, action === "archive"],
          )
        ).rowCount,
      );
    }
    return false;
  });
}

export async function stopWebReply(form: FormData) {
  const { userId, profileId } = await identity(form);
  const id = field(form, "turn");
  const conversation = field(form, "conversation");
  if (!uuid.test(id) || !uuid.test(conversation)) return;
  const cancelled = await transaction(async (client) => {
    await lockProfile(client, userId, profileId);
    return stopBrowserWork(client, profileId, conversation, id);
  });
  if (cancelled) replyControllers.get(id)?.abort();
}

export async function sendTurn(form: FormData) {
  const { userId, profileId } = await identity(form);
  return (await sendBrowserTurn(form, userId, profileId)).href;
}
