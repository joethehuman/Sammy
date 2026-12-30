"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { householdAdminUrl, replyReviewUrl } from "../lib/household-admin-url";
import { workspaceNotice } from "../lib/workspace-notices";
import { assessReply } from "../lib/reply-review-history";
import { notFound, redirect } from "next/navigation";
import { changeSettings } from "../lib/household-settings";
import { householdActor, uuid } from "../lib/household";
import {
  BillingConnectionError,
  connectBilling,
  disconnectBilling,
  type BillingProvider,
} from "../lib/household-billing";
import { replaceOwnerPassword } from "../lib/owner-password";

async function admin() {
  const actor = await householdActor(await headers());
  if (actor?.role !== "owner") redirect("/");
  return actor;
}

export async function saveReplyAssessment(form: FormData) {
  const actor = await admin();
  const profile = String(form.get("profile") ?? "");
  const id = String(form.get("id") ?? "");
  if (!(await assessReply(actor, profile, id, String(form.get("assessment") ?? "")))) notFound();
  const before = String(form.get("before") ?? "");
  redirect(replyReviewUrl(profile, id, uuid.test(before) ? before : undefined) + "&saved=1");
}

export async function changeOwnerPassword(form: FormData) {
  const actor = await admin();
  const currentPassword = String(form.get("currentPassword") ?? "");
  const password = String(form.get("newPassword") ?? "");
  if (password !== form.get("confirmPassword")) return "The new passwords must match. Try again.";
  const result = await replaceOwnerPassword({ userId: actor.userId, currentPassword }, password);
  if (result === "wrong-password") return "The current admin password is incorrect.";
  if (result === "invalid-length") return "Use 16–128 characters for your new admin password.";
  if (result !== "changed") return "Your admin credential is unavailable.";
  revalidatePath("/", "layout");
  redirect("/?notice=admin-password-changed");
}

async function saveSection(section: Parameters<typeof changeSettings>[1], form: FormData) {
  const error = await changeSettings(await admin(), section, form);
  if (error) return error;
  // Every owner section can be reached through the same optional catch-all route.
  // Invalidate its layout so a client-side navigation keeps the saved revision.
  revalidatePath("/account/household", "layout");
}

export async function saveProfileRules(form: FormData) {
  return saveSection("rules", form);
}

export async function saveHouseholdTools(form: FormData) {
  return saveSection("tools", form);
}

export async function saveTimeZone(form: FormData) {
  return saveSection("timeZone", form);
}

export async function saveMemberHelp(form: FormData) {
  return saveSection("help", form);
}

export async function saveReplyRetention(form: FormData) {
  return saveSection("retention", form);
}

export async function saveHouseholdModels(form: FormData) {
  return saveSection("models", form);
}

function billingNotice(notice: string): never {
  redirect(householdAdminUrl("settings", undefined, notice) + "#billing");
}

export async function saveBillingConnection(provider: BillingProvider, form: FormData) {
  const actor = await admin();
  if (process.env.SAMMY_LOCAL_DEMO === "1") return workspaceNotice("billing-unavailable");
  if (provider !== "openai" && provider !== "digitalocean") billingNotice("billing-invalid");
  try {
    await connectBilling(
      actor,
      provider,
      String(form.get("key") ?? "").trim(),
      String(form.get("target") ?? "").trim(),
      String(form.get("scope") ?? ""),
    );
  } catch (error) {
    return workspaceNotice(error instanceof BillingConnectionError ? error.notice : "billing-unavailable");
  }
  billingNotice("billing-connected");
}

export async function removeBillingConnection(provider: BillingProvider) {
  const actor = await admin();
  if (process.env.SAMMY_LOCAL_DEMO === "1") return workspaceNotice("billing-unavailable");
  if (provider !== "openai" && provider !== "digitalocean") billingNotice("billing-invalid");
  try {
    await disconnectBilling(actor, provider);
  } catch (error) {
    return workspaceNotice(error instanceof BillingConnectionError ? error.notice : "billing-unavailable");
  }
  billingNotice("billing-disconnected");
}
