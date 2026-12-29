"use server";

import { refresh, revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { workspaceNotice } from "../lib/workspace-notices";
import { ownerId, uuid } from "../lib/household";
import { scopedDb } from "../lib/db-scope";
import { approvePairing, revokeOwnerVoiceBinding } from "../lib/pairing";

function devicesLocation(form: FormData, notice: string) {
  const query = new URLSearchParams({ view: "devices", notice });
  const profile = form.get("profile");
  if (typeof profile === "string" && uuid.test(profile)) query.set("profile", profile);
  return `/?${query}`;
}

export async function approveDevicePairing(form: FormData) {
  const userId = await ownerId(await headers());
  if (!userId) redirect("/");
  const profile = form.get("profile");
  const code = form.get("code");
  if (typeof profile !== "string" || typeof code !== "string") {
    return workspaceNotice("pair-invalid");
  }
  const notice = await approvePairing(userId, profile, code.trim()).catch(() => "pair-unavailable");
  if (notice !== "pair-approved") return workspaceNotice(notice);
  revalidatePath("/");
  redirect(devicesLocation(form, notice));
}

export async function renameDeviceBinding(form: FormData) {
  const userId = await ownerId(await headers());
  if (!userId) redirect("/");
  const profile = String(form.get("profile") ?? "");
  const binding = String(form.get("binding") ?? "");
  const label = String(form.get("deviceLabel") ?? "")
    .trim()
    .normalize("NFC");
  if (!uuid.test(profile) || !uuid.test(binding) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label) || label.length > 48)
    return "Use up to 48 characters for this device.";
  const result = await scopedDb(profile, userId).query(
    `UPDATE voice_bindings b SET label=$3 FROM profiles p
     WHERE b.profile_id=$1 AND b.id=$2 AND b.revoked_at IS NULL AND b.expires_at>now()
       AND p.id=b.profile_id AND public.sammy_admin_of(p.household_id)`,
    [profile, binding, label || null],
  );
  if (!result.rowCount) return "This pairing is no longer available.";
  refresh();
}

export async function revokeDeviceBinding(form: FormData) {
  const userId = await ownerId(await headers());
  if (!userId) redirect("/");
  const binding = form.get("binding");
  const revoked =
    typeof binding === "string" && (await revokeOwnerVoiceBinding(userId, binding).catch(() => false));
  if (!revoked) return workspaceNotice("device-unavailable");
  revalidatePath("/");
  redirect(devicesLocation(form, "device-revoked"));
}
