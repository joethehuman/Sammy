"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { householdActor } from "../lib/household";
import { instructionHistory, revisionNumber, saveInstructions } from "../lib/owner-instructions";
import { previewInstructions, type Surface } from "../lib/instruction-preview";

async function owner() {
  const actor = await householdActor(await headers());
  if (!actor || actor.role !== "owner") redirect("/");
  return actor;
}

export async function saveGuidance(profile: string | null, form: FormData) {
  const error = await saveInstructions(await owner(), profile, form);
  // Include the current version even after a conflict so the owner can
  // compare both copies without leaving the editor or losing the draft.
  revalidatePath("/account/household", "layout");
  return error;
}

export async function olderGuidance(profile: string | null, cursor: string) {
  const actor = await owner();
  const before = revisionNumber(cursor);
  if (!before) return { versions: [], before: null };
  return instructionHistory(actor, profile, before);
}

export async function previewGuidance(profile: string | null, text: string, surface: Surface) {
  return previewInstructions(await owner(), profile, text, surface);
}
