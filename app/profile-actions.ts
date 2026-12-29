"use server";

import sharp from "sharp";
import { refresh } from "next/cache";
import { centeredCrop, pictureCrop } from "../lib/profile-picture-crop";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { transaction } from "../lib/db";
import { householdActor, lockProfile, uuid } from "../lib/household";
import { householdAdminUrl } from "../lib/household-admin-url";
import { provisionProfile, usernameValue, validName } from "../lib/create-profile";
import { householdUrl } from "../lib/household-controls";
import { changeLogin, profileDetailsVersion, validPassword, validUsername } from "../lib/profile-account";
import { readProfileDetails } from "../lib/profile-identity";

const value = (form: FormData, key: string) => String(form.get(key) ?? "");

async function actorFor(adminOnly = false) {
  const actor = await householdActor(await headers());
  if (!actor || (adminOnly && actor.role !== "owner")) redirect("/");
  return actor;
}

function identityError(error: unknown) {
  if (!error || typeof error !== "object" || !("constraint" in error)) return;
  switch (error.constraint) {
    case "profiles_household_id_name_key":
      return "A profile with that name already exists.";
    case "profiles_profile_slug_key":
      return "That profile link is already in use. Choose another name.";
    case "profiles_name_address":
      return "Choose a name that can be used as a profile link.";
    case "profiles_birthday":
      return "Enter a birthday on or before today.";
  }
}

export async function saveIdentity(form: FormData): Promise<string | null> {
  const actor = await actorFor();
  const id = value(form, "profile");
  const name = value(form, "name").trim().normalize("NFC");
  if (!uuid.test(id) || !validName(name)) return "Enter a profile name of up to 32 characters.";
  if (actor.role === "member" && actor.profileId !== id) return "Profile unavailable.";
  if (actor.role !== "owner" && form.has("birthday")) return "Only the household admin can change birthdays.";
  if (actor.role !== "owner" && form.has("ageBand"))
    return "Only the household admin can change the age range.";
  const details = readProfileDetails(form);
  if (typeof details === "string") return details;
  const color = form.get("color");
  if (color !== null && (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)))
    return "Choose a valid profile color.";
  const upload = form.get("picture");
  let picture: Buffer | null = null;
  if (upload instanceof File && upload.size) {
    if (upload.size > 6 * 1024 * 1024) return "Choose a picture smaller than 6 MB.";
    try {
      const image = sharp(Buffer.from(await upload.arrayBuffer()), { limitInputPixels: 40_000_000 });
      const metadata = await image.metadata();
      if (!["jpeg", "png", "webp"].includes(metadata.format ?? "")) {
        return "Choose a JPEG, PNG, or WebP picture.";
      }
      const x = Number(form.get("cropX") ?? centeredCrop.x);
      const y = Number(form.get("cropY") ?? centeredCrop.y);
      const zoom = Number(form.get("cropZoom") ?? centeredCrop.zoom);
      if (
        ![x, y, zoom].every(Number.isFinite) ||
        x < 0 ||
        x > 100 ||
        y < 0 ||
        y > 100 ||
        zoom < 1 ||
        zoom > 3
      ) {
        return "Adjust the picture crop and try again.";
      }
      const { width, height } = metadata.autoOrient;
      picture = await image
        .autoOrient()
        .extract(pictureCrop(width, height, { x, y, zoom }))
        .resize(192, 192)
        .webp({ quality: 82 })
        .toBuffer();
    } catch {
      return "That picture couldn’t be read. Choose another JPEG, PNG, or WebP.";
    }
  }
  let target: { id: string; profile_slug: string | null } | null;
  try {
    target = await transaction(async (client) => {
      const current = await lockProfile(client, actor.userId, id);
      if (current.name !== value(form, "expectedName")) return null;
      // Omitted fields (including admin-managed details) stay intact.
      // Reject a stale editor before changing any part of the profile.
      if (
        form.has("preferredName") ||
        form.has("genderOrPronouns") ||
        form.has("birthday") ||
        form.has("ageBand")
      ) {
        const saved = await client.query(
          `UPDATE profiles p SET preferred_name=CASE WHEN $3 THEN $4 ELSE p.preferred_name END,
            gender_or_pronouns=CASE WHEN $5 THEN $6 ELSE p.gender_or_pronouns END,
            birthday=CASE WHEN $7 THEN $8::date ELSE p.birthday END,
            age_band=CASE WHEN $9 THEN $10 ELSE p.age_band END
           WHERE p.id=$1 AND ${profileDetailsVersion}=$2`,
          [
            id,
            value(form, "detailsVersion"),
            form.has("preferredName"),
            details.preferredName,
            form.has("genderOrPronouns"),
            details.genderOrPronouns,
            form.has("birthday"),
            details.birthday,
            form.has("ageBand"),
            details.ageBand,
          ],
        );
        if (!saved.rowCount) return null;
      }
      let slug = current.profile_slug;
      // A nickname edit must also leave a legacy or ID-only link alone.
      if (name !== current.name || form.has("reviewName")) {
        const renamed = await client.query<{ profile_slug: string }>(
          "UPDATE profiles SET name=$2 WHERE id=$1 RETURNING profile_slug",
          [id, name],
        );
        slug = renamed.rows[0].profile_slug;
      }
      if (color !== null) {
        await client.query("UPDATE profiles SET color=$2 WHERE id=$1 AND color IS DISTINCT FROM $2", [
          id,
          color,
        ]);
      }
      if (picture || form.get("removePicture") === "yes") {
        await client.query(
          `UPDATE profiles SET profile_picture=$2,
          picture_version=CASE WHEN $2::bytea IS NULL THEN NULL ELSE gen_random_uuid() END WHERE id=$1`,
          [id, picture],
        );
      }
      return { id, profile_slug: slug };
    });
    if (!target) return "The profile changed while you were editing. Reload the page and try again.";
  } catch (error) {
    const message = identityError(error);
    if (message) return message;
    throw error;
  }
  const view = actor.role === "owner" && form.get("manage") === "yes" ? "manage" : "settings";
  if (name !== value(form, "expectedName") || form.has("reviewName")) {
    redirect(householdUrl(target, view, { notice: "profile-saved" }) + "#profile");
  }
  refresh();
  return null;
}

export async function createProfile(_previous: string | null, form: FormData): Promise<string | null> {
  const actor = await actorFor(true);
  let id: string | null;
  try {
    const result = await provisionProfile(actor, form);
    if ("error" in result) return result.error;
    id = result.id;
  } catch (error) {
    const message = identityError(error);
    if (message) return message;
    if (error && typeof error === "object" && "code" in error && error.code === "23505")
      return "That username is taken. Choose another username.";
    console.error("Profile creation failed", {
      code: error && typeof error === "object" && "code" in error ? error.code : "unavailable",
    });
    return "We couldn’t finish creating this profile. Try again.";
  }
  redirect(
    id
      ? householdAdminUrl("controls", id, "profile-added")
      : householdAdminUrl("overview", undefined, "profile-deleted"),
  );
}

export async function updateCredentials(form: FormData) {
  const actor = await actorFor(true);
  const profile = value(form, "profile");
  const username = usernameValue(form);
  const password = value(form, "password");
  if (!uuid.test(profile)) redirect("/");
  if (!validUsername(username) || (password && !validPassword(password))) {
    return "Check the username and password. Passwords must be at least 12 characters.";
  }
  let saved: boolean;
  try {
    saved = await transaction(async (client) => {
      await lockProfile(client, actor.userId, profile);
      return changeLogin(client, actor, profile, username, password, value(form, "loginVersion"));
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      return "That username is already in use.";
    }
    throw error;
  }
  if (!saved)
    return "Sign-in details changed in another tab. Reload before setting a new username or password.";
  refresh();
}

export async function deleteProfile(form: FormData) {
  const actor = await actorFor(true);
  const profile = value(form, "profile");
  if (!uuid.test(profile)) redirect("/");
  if (value(form, "confirmation") !== "DELETE")
    redirect(householdUrl(profile, "manage", { notice: "confirm-delete" }));
  await transaction(async (client) => {
    await lockProfile(client, actor.userId, profile);
    const account = await client.query(
      "SELECT user_id FROM memberships WHERE profile_id=$1 AND household_id=$2 AND role='member'",
      [profile, actor.householdId],
    );
    const media = await client.query(
      "SELECT 1 FROM family_items WHERE profile_id=$1 AND kind IN ('image','pdf') LIMIT 1",
      [profile],
    );
    await client.query(
      `INSERT INTO profile_agents(profile_id,household_id,request_id,state,desired,session_id,owned_config,purge_media,provider_attempted)
       SELECT id,household_id,create_request_id,'deleting','removed',NULL,false,$2,false FROM profiles WHERE id=$1
       ON CONFLICT(profile_id) DO UPDATE SET state='deleting',desired='removed',sealed_secret=NULL,
       next_attempt=now(),attempts=0,failure=NULL,purge_media=excluded.purge_media`,
      [profile, Boolean(media.rowCount)],
    );
    await client.query("DELETE FROM profiles WHERE id=$1", [profile]);
    if (account.rowCount) {
      // Better Auth adapters can use different FK cascade settings. Explicitly revoke every session.
      const member = account.rows[0].user_id;
      await client.query('DELETE FROM session WHERE "userId"=$1', [member]);
      await client.query('DELETE FROM account WHERE "userId"=$1', [member]);
      await client.query('DELETE FROM "user" WHERE id=$1', [member]);
    }
  });
  redirect(householdUrl(undefined, "chat", { notice: "profile-deleted" }));
}
