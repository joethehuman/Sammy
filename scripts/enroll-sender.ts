// Enroll one dedicated renewable provider grant from JSON on standard input.
import { databaseConfigured, db } from "../lib/db.ts";
import { grantTable, sealGrant, senderScope } from "../lib/harness-sender.ts";

const [target, action, ...extra] = process.argv.slice(2);
const use = target === "--gateway" ? "gateway" : target === "--workspace" ? "workspace" : undefined;
if (!use || (action !== undefined && action !== "--remove") || extra.length) {
  console.error("Usage: scripts/enroll-sender.ts (--gateway | --workspace) [--remove]");
  process.exitCode = 2;
} else {
  try {
    if (!databaseConfigured()) throw new Error("Provide the administration database explicitly.");
    if (action === "--remove") {
      await db.query(`DELETE FROM public.${grantTable[use]} WHERE singleton`);
      console.log(`Local ${use} enrollment removed. Check provider revocation separately.`);
    } else {
      await enroll(use);
    }
  } catch {
    console.error(
      "Enrollment change failed. Check the operator connection, encryption secret and scoped grant.",
    );
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

async function enroll(use: keyof typeof grantTable) {
  if (process.stdin.isTTY) throw new Error("Provide sender enrollment JSON on standard input.");
  let data = "";
  for await (const chunk of process.stdin) {
    data += chunk.toString();
    if (data.length > 16_384) throw new Error("Invalid sender enrollment.");
  }
  const grant = JSON.parse(data);
  if (
    !senderScope(grant.scope, use) ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.expiresAt <= Date.now() ||
    ![grant.clientId, grant.refreshToken, grant.accessToken].every(
      (v) => typeof v === "string" && v.length >= 8,
    )
  ) {
    throw new Error("Provide a dedicated grant scoped to its operation.");
  }
  await db.query(
    `INSERT INTO public.${grantTable[use]} (singleton,sealed) VALUES (true,$1) ON CONFLICT (singleton) DO UPDATE SET sealed=EXCLUDED.sealed`,
    [
      sealGrant(
        {
          clientId: grant.clientId,
          refreshToken: grant.refreshToken,
          accessToken: grant.accessToken,
          expiresAt: grant.expiresAt,
        },
        use,
      ),
    ],
  );
  console.log(`Scoped ${use} enrolled.`);
}
