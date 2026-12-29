import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { transaction } from "../../lib/db.ts";

/** Local integration tests need ordinary logins. The public signup route stays closed. */
export async function createFixtureAccount({
  name,
  email,
  password,
}: {
  name: string;
  email: string;
  password: string;
}) {
  if (
    process.env.SAMMY_TEST_SIGNUP !== "1" ||
    !process.env.PGHOST?.startsWith("/") ||
    !process.env.PGDATABASE ||
    process.env.DATABASE_URL ||
    !process.env.SAMMY_TEST_DB_OWNER ||
    !email.endsWith("@example.test")
  ) {
    throw new Error("Create synthetic accounts only in an isolated Unix-socket test database.");
  }
  const id = randomUUID();
  const hash = await hashPassword(password);
  return transaction(async (client) => {
    await client.query(
      `INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
       VALUES($1,$2,$3,false,now(),now())`,
      [id, name, email],
    );
    await client.query(
      `INSERT INTO account(id,"accountId","providerId","userId",password,"createdAt","updatedAt")
       VALUES($1,$2,'credential',$2,$3,now(),now())`,
      [randomUUID(), id, hash],
    );
    return { user: { id } };
  });
}
