import { randomUUID } from "node:crypto";
import { getAuth } from "../../lib/auth";
import { db, transaction } from "../../lib/db";
import { setProfileScope } from "../../lib/db-scope";
import { createMember } from "../../lib/profile-account";

if (
  process.env.SAMMY_DEMO_PHASE !== "seed" ||
  Reflect.get(globalThis, Symbol.for("sammy.localDemo")) !== true
) {
  throw new Error("Use pnpm demo to create a disposable household.");
}

try {
  const { user } = await getAuth().api.signInEmail({
    body: { email: "owner@example.test", password: process.env.OWNER_PASSWORD! },
  });
  await transaction(async (client) => {
    await setProfileScope(client, "", user.id);
    const {
      rows: [owner],
    } = await client.query("SELECT household_id FROM memberships WHERE user_id=$1 AND role='owner'", [user.id]);
    const household = owner.household_id;
    for (const [name, color] of [
      ["River", "#166ca9"],
      ["Sky", "#7354a3"],
    ]) {
      await setProfileScope(client, "", user.id);
      const {
        rows: [profile],
      } = await client.query(
        `INSERT INTO profiles(household_id, name, color, create_request_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [household, name, color, randomUUID()],
      );
      await setProfileScope(client, profile.id, user.id);
      await createMember(
        client,
        household,
        profile.id,
        name,
        name.toLowerCase(),
        process.env[name.toUpperCase() + "_PASSWORD"]!,
      );
    }
  });
} finally {
  await db.end();
}
