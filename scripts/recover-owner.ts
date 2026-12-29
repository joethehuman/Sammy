import { db } from "../lib/db.ts";
import { ownerPasswordMin, ownerPasswordMax, replaceOwnerPassword } from "../lib/owner-password.ts";
import { OwnerInputError, promptOwnerPassword } from "./owner-secret.ts";

async function recover() {
  const email = process.env.OWNER_EMAIL?.trim().toLowerCase();
  if (!email || !process.env.DATABASE_URL)
    throw new OwnerInputError("Set OWNER_EMAIL and the schema-owner DATABASE_URL.");
  const password = await promptOwnerPassword();
  const result = await replaceOwnerPassword({ recoveryEmail: email }, password);
  if (result === "invalid-length")
    throw new OwnerInputError(`Use ${ownerPasswordMin}–${ownerPasswordMax} characters.`);
  if (result !== "changed")
    throw new OwnerInputError(
      "No matching household owner credential. Check the email and database connection.",
    );
  console.log("Owner password reset. All owner web sessions have been signed out.");
}

try {
  await recover();
} catch (error) {
  // Database/driver errors can contain connection details.
  console.error(
    error instanceof OwnerInputError
      ? error.message
      : "Recovery could not finish. Check the database connection and try again.",
  );
  process.exitCode = 1;
} finally {
  await db.end();
}
