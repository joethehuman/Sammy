import { createFixtureAccount } from "./account.ts";
// Disposable, restricted-runtime fixtures shared by the integrity and timing checks.
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { getAuth } from "../../lib/auth";
import { db } from "../../lib/db";

export async function memoryHousehold() {
  if (
    process.env.DATABASE_URL ||
    !process.env.PGHOST?.startsWith("/") ||
    !process.env.SAMMY_TEST_DB_OWNER ||
    process.env.SAMMY_TEST_SIGNUP !== "1" ||
    process.env.OPENAI_API_KEY ||
    process.env.DO_INFERENCE_API_KEY
  )
    throw new Error("Use a disposable Unix-socket database and synthetic auth without provider credentials.");
  process.env.DO_INFERENCE_API_KEY = "fixture";
  const owner = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
  await owner.connect();
  const house = randomUUID(),
    users: string[] = [];
  await owner.query(
    "INSERT INTO households(id,allow_web,allow_images,allow_workspace,allow_devices) VALUES($1,true,true,true,true)",
    [house],
  );

  async function account() {
    const email = randomUUID() + "@example.test",
      password = randomBytes(24).toString("hex");
    const { user } = await createFixtureAccount({ email, password, name: "Test member" });
    users.push(user.id);
    const login = await getAuth().api.signInEmail({ body: { email, password }, asResponse: true });
    const headers = new Headers({
      cookie: login.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });
    return { user: user.id, headers };
  }
  async function member(automatic = true) {
    const profile = randomUUID(),
      hash = randomBytes(32);
    await owner.query(
      "INSERT INTO profiles(id,name,household_id,conversation_mode,memory_enabled,allow_auto_memory) VALUES($1,$2,$3,'managed',true,$4)",
      [profile, "Test " + profile.slice(0, 8), house, automatic],
    );
    const {
      rows: [{ id: thread }],
    } = await owner.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]);
    const {
      rows: [{ id: binding }],
    } = await owner.query(
      `INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at)
      VALUES($1,$2,$3,now()+interval '1 day') RETURNING id`,
      [profile, thread, hash],
    );
    const actor = await account();
    await owner.query(
      "INSERT INTO memberships(household_id,user_id,profile_id,role) VALUES($1,$2,$3,'member')",
      [house, actor.user, profile],
    );
    return { profile, thread: thread as string, binding: binding as string, hash, ...actor };
  }
  async function close() {
    await owner.query("DELETE FROM households WHERE id=$1", [house]);
    await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
    await Promise.all([owner.end(), db.end()]);
  }
  return { owner, house, member, account, close };
}
