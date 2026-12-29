// Called only from scripts/database/rehearse.ts with a fresh socket cluster.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { db } from "../lib/db";
import { senderToken } from "../lib/harness-sender";

const owner = process.env.SAMMY_TEST_DB_OWNER;
if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  process.env.SAMMY_TEST_SIGNUP !== "1" ||
  !process.env.PGDATABASE?.startsWith("check_") ||
  !owner
)
  throw new Error("Use pnpm run check:database --enrollment.");

const gateway = {
  clientId: randomUUID(),
  refreshToken: randomUUID(),
  accessToken: randomUUID(),
  expiresAt: Date.now() + 900_000,
  scope: "action_gateway:execute",
};
const workspace = {
  ...gateway,
  accessToken: randomUUID(),
  refreshToken: randomUUID(),
  scope:
    "agent_harness_session:manage agent_harness_session:read agent_harness_session:operate agent_harness_session:create",
};
function run(args: string[], input?: object, user = owner) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/fixtures/reject-unmocked-fetch.cjs",
      "--experimental-strip-types",
      "scripts/enroll-sender.ts",
      ...args,
    ],
    {
      env: { ...process.env, PGUSER: user },
      input: JSON.stringify(input ?? {}),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (result.error) throw result.error;
  for (const secret of [gateway, workspace].flatMap((g) => [g.clientId, g.accessToken, g.refreshToken]))
    assert.ok(!(result.stdout + result.stderr).includes(secret));
  return result.status;
}

try {
  process.env.ACTION_GATEWAY_MODE = "oauth";
  process.env.SAMMY_WORKSPACE_AUTH = "oauth";
  assert.equal(run(["--gateway", "--workspace"], gateway), 2);
  assert.equal(run(["--workspace"], gateway), 1);
  assert.equal(run(["--gateway"], { ...gateway, scope: "action_gateway:execute billing:read" }), 1);
  assert.equal(run(["--gateway"], { ...gateway, expiresAt: 1 }), 1);
  assert.equal(run(["--gateway"], gateway, process.env.PGUSER), 1);
  assert.equal(run(["--workspace"], workspace), 0);
  assert.equal(run(["--gateway"], gateway), 0);
  assert.equal(await senderToken(undefined, "workspace"), workspace.accessToken);
  assert.equal(await senderToken(undefined, "gateway"), gateway.accessToken);
  assert.equal(run(["--gateway", "--remove"], {}, process.env.PGUSER), 1);
  assert.equal(run(["--gateway", "--remove", "--workspace"]), 2);
  assert.equal(await senderToken(undefined, "gateway"), gateway.accessToken);
  assert.equal(run(["--gateway", "--remove"]), 0);
  assert.equal(run(["--gateway", "--remove"]), 0);
  await assert.rejects(senderToken(undefined, "gateway"), /needs enrollment/);
  assert.equal(await senderToken(undefined, "workspace"), workspace.accessToken);
  assert.equal(run(["--workspace", "--remove"]), 0);
  await assert.rejects(senderToken(undefined, "workspace"), /needs enrollment/);
  console.log(
    "Passed separate gateway and workspace grants, rejected scope errors, expired grants, ambiguous requests and runtime enrollment changes.",
  );
} finally {
  await db.end();
}
