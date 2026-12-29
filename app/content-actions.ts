"use server";
import { updateSavedFavorite } from "../lib/family-content";
import { refresh } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { householdActor, lockProfile, uuid } from "../lib/household";
import { transaction } from "../lib/db";
import { scopedDb } from "../lib/db-scope";
import { manageMemory, memoryPage, memoryOrigins } from "../lib/memory-store";
import { memoryTopics, type MemoryTopic } from "../lib/memory-topics";
import { familySafeText } from "../lib/family-policy";

async function actorFor(form: FormData) {
  const actor = await householdActor(await headers());
  if (!actor) redirect("/");
  const profile = String(form.get("profile") ?? "");
  if (!uuid.test(profile)) throw new Error("Profile unavailable.");
  return { profile, userId: actor.userId };
}

export async function findMemories(form: FormData) {
  const { profile, userId } = await actorFor(form);
  return memoryPage(
    profile,
    userId,
    String(form.get("query") ?? ""),
    String(form.get("topic") ?? ""),
    String(form.get("source") ?? ""),
    Number(form.get("page")),
    form.get("paused") === "true",
  );
}

async function memoryTarget(form: FormData) {
  const actor = await actorFor(form);
  const id = String(form.get("id") ?? "");
  const version = Number(form.get("version"));
  if (!uuid.test(id) || !Number.isSafeInteger(version) || version < 1) throw new Error("Memory unavailable.");
  return { ...actor, id, version };
}

export async function showMemoryOrigins(form: FormData) {
  const { profile, userId, id, version } = await memoryTarget(form);
  return memoryOrigins(scopedDb(profile, userId), profile, id, version);
}

async function changeMemory(
  form: FormData,
  edit?: { text: string; topic: MemoryTopic } | { resume: true; rulesRevision: number },
) {
  const { profile, userId, id, version } = await memoryTarget(form);
  const identityRevision = Number(form.get("identityRevision") ?? -1);
  if (edit && (!Number.isSafeInteger(identityRevision) || identityRevision < 0))
    return "Reload the page and check this memory again.";
  const changed = await transaction(async (client) => {
    const access = await lockProfile(client, userId, profile);
    if (
      edit &&
      (!access.memoryReady ||
        !(await client.query("SELECT FROM profiles WHERE id=$1 AND memory_enabled", [profile])).rowCount)
    )
      return "Memory is off. You can remove existing facts.";
    return manageMemory(client, profile, id, version, edit && { ...edit, identityRevision });
  });
  refresh();
  if (typeof changed === "string") return changed;
  if (!changed)
    return "The profile or memory changed, or this matches another fact. Reload and check it again.";
}

export async function updateMemory(form: FormData) {
  const text = String(form.get("text") ?? "").trim();
  const topic = String(form.get("topic") ?? "");
  if (!familySafeText(text, 400) || !Object.hasOwn(memoryTopics, topic))
    return "Choose a topic and enter up to 400 characters.";
  return changeMemory(form, { text, topic: topic as MemoryTopic });
}

export async function deleteMemory(form: FormData) {
  return changeMemory(form);
}

export async function resumeMemory(form: FormData) {
  const rulesRevision = Number(form.get("rulesRevision") ?? -1);
  if (!Number.isSafeInteger(rulesRevision) || rulesRevision < 0)
    return "Reload the page and check this memory again.";
  return changeMemory(form, { resume: true, rulesRevision });
}

export async function setSavedFavorite(form: FormData) {
  const { profile, userId } = await actorFor(form);
  const id = String(form.get("id"));
  if (!uuid.test(id)) throw new Error("Saved item unavailable.");
  const value = form.get("favorite") === "true";
  await updateSavedFavorite(profile, userId, id, form.get("kind") === "file", value);
  refresh();
}

export async function deleteProjectVersion(form: FormData) {
  const { profile, userId } = await actorFor(form);
  const id = String(form.get("id") ?? "");
  if (!uuid.test(id) || form.get("confirm") !== "delete-version") throw new Error("Version unavailable.");
  const removed = await transaction(async (client) => {
    await lockProfile(client, userId, profile);
    const {
      rows: [row],
    } = await client.query<{ ids: string[] | null }>("SELECT public.sammy_delete_project_version($1) AS ids", [
      id,
    ]);
    return row.ids;
  });
  if (removed?.length) refresh();
  return removed;
}

export async function removeSavedItem(form: FormData) {
  const { profile, userId } = await actorFor(form);
  const id = String(form.get("id") ?? "");
  if (!uuid.test(id)) throw new Error("Saved item unavailable.");
  await transaction(async (client) => {
    await lockProfile(client, userId, profile);
    if (form.get("kind") === "file") {
      await client.query(
        "UPDATE chat_files SET hidden_from_saved=true WHERE profile_id=$1 AND id=$2 AND output",
        [profile, id],
      );
      return;
    }
    await client.query(
      "DELETE FROM family_items WHERE profile_id=$1 AND id=$2 AND kind NOT IN ('image','pdf')",
      [profile, id],
    );
    await client.query(
      `UPDATE family_items SET status='deleting',attempts=0,lease_token=NULL,lease_until=NULL,job_input=NULL
      WHERE profile_id=$1 AND id=$2 AND kind IN ('image','pdf') AND status<>'deleting'`,
      [profile, id],
    );
  });
  refresh();
}
