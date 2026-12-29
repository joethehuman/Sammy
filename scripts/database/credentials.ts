import assert from "node:assert/strict";
import { getAuth } from "../../lib/auth.ts";
import { db } from "../../lib/db.ts";
import { replaceOwnerPassword } from "../../lib/owner-password.ts";

// Invoked by rehearse.ts only, with its isolated Unix-socket login.
const { PGHOST, PGUSER, PGDATABASE, TEST_PASSWORD, TEST_REPLACEMENT } = process.env;
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(PGHOST?.startsWith("/") && PGHOST === url.searchParams.get("host"));
assert.ok(PGDATABASE === "fresh" || PGDATABASE === "restored");
assert.equal(url.pathname, "/" + PGDATABASE);
assert.equal(url.username, PGUSER);
const email = "owner@example.test";
try {
  if (TEST_REPLACEMENT) {
    assert.equal(PGUSER, "audit_owner");
    assert.equal(PGDATABASE, "restored");
    const sessions = async () => (await db.query("SELECT FROM session")).rowCount;
    assert.equal(await sessions(), 1);
    assert.equal(
      await replaceOwnerPassword({ recoveryEmail: "missing@example.test" }, TEST_REPLACEMENT),
      "unavailable",
    );
    assert.equal(await sessions(), 1);
    assert.equal(await replaceOwnerPassword({ recoveryEmail: email }, TEST_REPLACEMENT), "changed");
    assert.equal(await sessions(), 0);
  } else {
    assert.ok(TEST_PASSWORD);
    assert.equal(PGUSER, "audit_runtime");
    const login = await getAuth().api.signInEmail({ body: { email, password: TEST_PASSWORD } });
    assert.equal(login.user.email, email);
  }
} finally {
  await db.end();
}
