import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import type { PoolClient } from "pg";
import { scopedDb } from "./db-scope";
import type { HouseholdActor } from "./household";
import { profileDetailsColumns, type ProfileDetails } from "./profile-identity";

export const validUsername = (name: string) => /^[a-z0-9_.-]{3,32}$/.test(name);
export const validPassword = (password: string) => password.length >= 12 && password.length <= 128;

// Only the selected profile's Settings form needs the full birthday. Keep it
// off the household list, conversation shell and device responses.
export const profileDetailsVersion =
  "md5(ROW(p.preferred_name,p.gender_or_pronouns,p.birthday,p.age_band,p.identity_revision)::text)";

// Owner forms need a revision even when just the password changes. Compare
// row identities and modification times without reading password material.
const loginVersion = `md5(ROW(u.id,u.username,a.id,
  extract(epoch FROM u."updatedAt"),extract(epoch FROM a."updatedAt"))::text)`;

export async function profileSettings(profileId: string, userId: string) {
  const result = await scopedDb(profileId, userId).query<
    ProfileDetails & { version: string; username: string | null; loginVersion: string | null }
  >(
    `SELECT ${profileDetailsColumns}, ${profileDetailsVersion} AS version,
       member.username, member.version AS "loginVersion"
     FROM profiles p LEFT JOIN LATERAL (
       SELECT u.username, ${loginVersion} AS version
       FROM memberships m JOIN "user" u ON u.id=m.user_id
       JOIN account a ON a."userId"=u.id AND a."providerId"='credential'
       WHERE m.profile_id=p.id AND m.household_id=p.household_id AND m.role='member'
         AND public.sammy_admin_of(p.household_id)
     ) member ON true
     WHERE p.id=$1`,
    [profileId],
  );
  if (!result.rowCount) throw new Error("Profile unavailable.");
  return result.rows[0];
}

// Use Better Auth's credential format in the same transaction as the profile and membership.
export async function createMember(
  client: PoolClient,
  householdId: string,
  profileId: string,
  name: string,
  username: string,
  password: string,
) {
  const userId = randomUUID();
  const digest = await hashPassword(password);
  await client.query(
    `INSERT INTO "user"(id,name,email,"emailVerified",username,"displayUsername","createdAt","updatedAt")
     VALUES ($1,$2,$3,false,$4,$4,now(),now())`,
    [userId, name, `${userId}@sammy.invalid`, username],
  );
  await client.query(
    `INSERT INTO account(id,"accountId","providerId","userId",password,"createdAt","updatedAt")
     VALUES ($1,$2,'credential',$2,$3,now(),now())`,
    [randomUUID(), userId, digest],
  );
  await client.query(
    "INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES ($1,$2,'member',$3)",
    [householdId, userId, profileId],
  );
}

export async function changeLogin(
  client: PoolClient,
  actor: HouseholdActor,
  profileId: string,
  username: string,
  password: string,
  expectedVersion: string,
) {
  if (actor.role !== "owner") return false;
  const result = await client.query<{ id: string; version: string }>(
    `SELECT u.id,${loginVersion} AS version FROM memberships m JOIN "user" u ON u.id=m.user_id
     JOIN account a ON a."userId"=u.id AND a."providerId"='credential'
     WHERE m.profile_id=$1 AND m.household_id=$2 AND m.role='member' FOR UPDATE OF a,u`,
    [profileId, actor.householdId],
  );
  const account = result.rows[0];
  if ((account?.version ?? "") !== expectedVersion) return false;
  if (!account) {
    if (!validPassword(password)) return false;
    const profile = await client.query("SELECT name FROM profiles WHERE id=$1", [profileId]);
    await createMember(client, actor.householdId, profileId, profile.rows[0].name, username, password);
    return true;
  }
  await client.query('UPDATE "user" SET username=$1,"displayUsername"=$1,"updatedAt"=now() WHERE id=$2', [
    username,
    account.id,
  ]);
  if (password) {
    await client.query(
      `UPDATE account SET password=$1,"updatedAt"=now() WHERE "userId"=$2 AND "providerId"='credential'`,
      [await hashPassword(password), account.id],
    );
    await client.query('DELETE FROM session WHERE "userId"=$1', [account.id]);
  }
  return true;
}
