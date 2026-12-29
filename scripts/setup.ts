import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { webOrigin } from "../lib/web-origin.ts";
import { db, transaction } from "../lib/db.ts";
import { ownerPasswordMin, ownerPasswordMax } from "../lib/owner-password.ts";
import { MigrationError, migrate } from "./migrations.ts";
import { OwnerInputError, promptOwnerPassword } from "./owner-secret.ts";

async function setup() {
  const email = process.env.OWNER_EMAIL?.trim().toLowerCase();
  // Restrict owner addresses to the format accepted by the sign-in endpoint.
  const address = /^(?:[a-z0-9_'+-]+\.)*[a-z0-9_'+-]*[a-z0-9_+-]@(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/;
  if (!email || email.length > 254 || !address.test(email)) {
    throw new OwnerInputError("Set OWNER_EMAIL to a valid email address for the household owner.");
  }
  if (!process.env.DATABASE_URL || !process.env.RUNTIME_DB_ROLE?.trim()) {
    throw new OwnerInputError("Set the schema-owner DATABASE_URL and the separate RUNTIME_DB_ROLE login.");
  }
  if (!webOrigin(process.env.BETTER_AUTH_URL) || (process.env.BETTER_AUTH_SECRET?.trim().length ?? 0) < 32) {
    throw new OwnerInputError(
      "Set BETTER_AUTH_URL to an HTTPS origin or local HTTP address and BETTER_AUTH_SECRET to at least 32 random characters.",
    );
  }

  const password = process.env.OWNER_PASSWORD ?? (await promptOwnerPassword());
  if (password.length < ownerPasswordMin || password.length > ownerPasswordMax) {
    throw new OwnerInputError(`Use an owner password of ${ownerPasswordMin}–${ownerPasswordMax} characters.`);
  }
  await migrate();

  // Match createMember's Better Auth credential format. Keep signup disabled, even during setup.
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(42017)");
    const owners = await client.query(`SELECT u.email FROM memberships m
      JOIN "user" u ON m.user_id=u.id WHERE m.role='owner'`);
    if (owners.rowCount === 1 && owners.rows[0].email === email) {
      return "Owner already exists. Password unchanged. Use pnpm run recover-owner to reset it.";
    }
    if (
      owners.rowCount ||
      (await client.query('SELECT 1 FROM households UNION ALL SELECT 1 FROM "user" LIMIT 1')).rowCount
    ) {
      throw new OwnerInputError(
        "This database already has a household or accounts. Check OWNER_EMAIL and DATABASE_URL.",
      );
    }

    const userId = randomUUID();
    await client.query(
      `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
       VALUES ($1,'Household owner',$2,false,now(),now())`,
      [userId, email],
    );
    await client.query(
      `INSERT INTO account(id,"accountId","providerId","userId",password,"createdAt","updatedAt")
       VALUES ($1,$2,'credential',$2,$3,now(),now())`,
      [randomUUID(), userId, await hashPassword(password)],
    );
    const household = await client.query("INSERT INTO households DEFAULT VALUES RETURNING id");
    await client.query("INSERT INTO memberships(household_id,user_id,role) VALUES ($1,$2,'owner')", [
      household.rows[0].id,
      userId,
    ]);
    return "Household and owner created. Start the web service with the restricted database login.";
  });
}

try {
  console.log(await setup());
} catch (error) {
  // Never print raw driver errors, URLs, account identifiers or secrets.
  console.error(
    error instanceof OwnerInputError || error instanceof MigrationError
      ? error.message
      : "Setup failed. Check the schema-owner connection and run pnpm run migrate to inspect migration status.",
  );
  process.exitCode = 1;
} finally {
  await db.end();
}
