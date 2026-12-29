// Simulate an owner turning access off and back on while an operation
// yields to title review or private storage. The original must survive.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { directTurnScope } from "../lib/agent-binding";
import type { AssetRef } from "../lib/asset-reference";
import { scopedDb } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { copyVersion } from "../lib/version-copy";
import { memoryHousehold } from "./fixtures/memory-household";
import { fictionalProjectSettings } from "./fixtures/services";

const lab = await memoryHousehold();
fictionalProjectSettings();
Object.assign(process.env, {
  SPACES_BUCKET: "fixture",
  SPACES_REGION: "nyc3",
  SPACES_ACCESS_KEY_ID: "fixture",
  SPACES_SECRET_ACCESS_KEY: "fixture",
});
const { profile, thread, user } = await lab.member(false);
const { user: admin } = await lab.account();
const manager = scopedDb(profile, admin),
  child = scopedDb(profile, user);
const permit = async (allowed: boolean) => {
  assert.equal(
    (await manager.query("UPDATE profiles SET permit_workspace=$2 WHERE id=$1", [profile, allowed])).rowCount,
    1,
  );
};
const saved = async () => (await child.query("SELECT FROM saved_versions")).rowCount;
const copy = (ref: AssetRef, title?: string) =>
  copyVersion(
    { userId: user },
    {
      profileId: profile,
      ref,
      operation: title ? "fork" : "restore",
      title,
      requestId: randomUUID(),
    },
  );
type Stage = "review" | "download" | "upload";
let revokeAt: Stage | undefined;
const steps: Stage[] = [];
async function step(current: Stage) {
  steps.push(current);
  if (revokeAt === current) {
    revokeAt = undefined;
    await permit(false);
    await permit(true);
  }
}

try {
  await lab.owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    lab.house,
    admin,
  ]);
  const {
    rows: [{ ref }],
  } = await child.query(
    `INSERT INTO family_items(profile_id,kind,title,status)
    VALUES($1,'pdf','Field guide','ready') RETURNING 'media:'||id AS ref`,
    [profile],
  );
  let verdict = "ALLOW",
    uploaded: string | undefined;
  mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /\/chat\/completions$/);
    await step("review");
    return Response.json({
      model: JSON.parse(String(options.body)).model,
      choices: [{ finish_reason: "stop", message: { content: verdict } }],
    });
  });
  mock.method(S3Client.prototype, "send", async (request: GetObjectCommand | PutObjectCommand) => {
    if (request instanceof GetObjectCommand) {
      await step("download");
      return { Body: { transformToWebStream: () => new Response(new Uint8Array([1, 2, 3])).body } };
    }
    assert.ok(request instanceof PutObjectCommand);
    assert.equal(request.input.ACL, "private");
    uploaded = request.input.Key;
    await step("upload");
    return {};
  });

  for (const stage of ["review", "download", "upload"] as const) {
    steps.length = 0;
    revokeAt = stage;
    const result = await copy(ref, stage === "review" ? "Field notes" : undefined);
    assert.ok(result && "error" in result);
    assert.match(result.error, /access changed/i);
    assert.deepEqual(steps, stage === "upload" ? ["download", "upload"] : [stage]);
    assert.equal(await saved(), 1);
  }
  assert.ok(uploaded);
  assert.equal(
    (await child.query("SELECT FROM media_upload_cleanup WHERE object_key=$1", [uploaded])).rowCount,
    1,
  );
  steps.length = 0;
  verdict = "DECLINE";
  assert.deepEqual(await copy(ref, "New title"), { error: "Choose a different name for the copy." });
  assert.deepEqual(steps, ["review"]);
  verdict = "ALLOW";

  // A project with a brief follows a different path from a direct copy.
  for (const fork of [false, true]) {
    steps.length = 0;
    const id = randomUUID(),
      form = new FormData();
    form.set("turn", id);
    form.set("conversation", thread);
    form.set("question", "Please start a new field guide.");
    if (fork) form.set("assetRef", ref);
    assert.equal((await sendBrowserTurn(form, user, profile, () => {})).accepted?.id, id);
    revokeAt = "review";
    await applyFamilyDecision({ id, profileId: profile, sessionId: directTurnScope(profile) }, "answer", {
      kind: "project",
      title: "Field guide",
      brief: "Make a guide to local trees.",
      newProject: true,
      output: "pdf",
      ...(fork && { operation: "fork", assetRef: ref }),
    });
    assert.deepEqual(steps, ["review", "review"]);
    const {
      rows: [receipt],
    } = await child.query("SELECT status,answer FROM turns WHERE id=$1", [id]);
    assert.equal(receipt.status, "complete");
    assert.match(receipt.answer, /access changed/i);
    assert.equal((await child.query("SELECT FROM turns WHERE origin_turn_id=$1", [id])).rowCount, 0);
    assert.equal((await child.query("SELECT FROM conversations WHERE project_title IS NOT NULL")).rowCount, 0);
  }

  // Stored permissions still matter when the project helper is absent.
  steps.length = 0;
  delete process.env.SAMMY_WORKSPACE_TOKEN;
  await permit(false);
  const disabled = await copy(ref);
  assert.ok(disabled && "error" in disabled);
  await permit(true);
  delete process.env.SPACES_BUCKET;
  const missingStorage = await copy(ref);
  assert.ok(missingStorage && "error" in missingStorage);
  assert.deepEqual(steps, []);
  assert.equal(await saved(), 1);
  process.env.SPACES_BUCKET = "fixture";
  const restored = await copy(ref);
  assert.ok(restored && "number" in restored);
  assert.equal(restored.number, 2);
  assert.deepEqual(steps, ["download", "upload"]);
  assert.equal(await saved(), 2);
  assert.equal(
    (await child.query("SELECT FROM media_upload_cleanup WHERE object_key=$1", [uploaded])).rowCount,
    0,
  );
  console.log(
    "Passed access changes during project review, copy review and media staging, plus authorized direct restore.",
  );
} finally {
  mock.restoreAll();
  await lab.close();
}
