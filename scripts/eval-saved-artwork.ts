// Run through the isolation rehearsal. Media bytes stay in memory.
import { memoryHousehold } from "./fixtures/memory-household";
import { fictionalProjectSettings } from "./fixtures/services";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import sharp from "sharp";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { liveTurn, familyContext, type Scope } from "../lib/family-context";
import { applyFamilyDecision } from "../lib/family-broker";
import { retryCandidate, retryFailedProject, startProject } from "../lib/project-threads";
import { readProjectInputs } from "../lib/project-inputs";
import { startFamilyMediaWorker } from "../lib/family-media";

const lab = await memoryHousehold();
fictionalProjectSettings();
const { profile, thread: home } = await lab.member(false),
  { profile: other, thread: foreign } = await lab.member(false);
const { user: admin } = await lab.account();
await lab.owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
  lab.house,
  admin,
]);
Object.assign(process.env, {
  OPENAI_API_KEY: "fixture",
  SPACES_BUCKET: "fixture",
  SPACES_REGION: "nyc3",
  SPACES_ACCESS_KEY_ID: "fixture",
  SPACES_SECRET_ACCESS_KEY: "fixture",
});

const art = await sharp({ create: { width: 100, height: 100, channels: 3, background: "white" } })
  .composite([
    {
      input: Buffer.from(
        '<svg width="100" height="100"><path d="M5 86 L48 8 L93 86 Z" fill="none" stroke="black" stroke-width="5"/></svg>',
      ),
    },
  ])
  .png()
  .toBuffer();
let generations = 0;
let reads = 0;
const objects = new Map<string, Buffer>();
mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
  const { model } = JSON.parse(String(request.body));
  if (String(url).endsWith("/images/generations")) {
    generations++;
    return Response.json({ model, data: [{ b64_json: art.toString("base64") }] });
  }
  assert.ok(String(url).endsWith("/chat/completions"), "Unexpected provider call");
  return Response.json({ model, choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }] });
});
mock.method(
  S3Client.prototype,
  "send",
  async (command: DeleteObjectCommand | GetObjectCommand | PutObjectCommand) => {
    const key = command.input.Key!;
    if (command instanceof DeleteObjectCommand) {
      objects.delete(key);
      return {};
    }
    if (command instanceof PutObjectCommand) {
      objects.set(key, Buffer.from(command.input.Body as Buffer));
      return {};
    }
    assert.ok(command instanceof GetObjectCommand && objects.has(key));
    reads++;
    return { Body: { transformToWebStream: () => new Response(new Uint8Array(objects.get(key)!)).body } };
  },
);

async function newTurn(profileId: string, conversationId: string, question: string) {
  const scope = { profileId, id: randomUUID(), sessionId: directTurnScope(profileId) };
  const conn = scopedDb(profileId);
  const {
    rows: [profile],
  } = await conn.query("SELECT context_revision FROM profiles WHERE id=$1", [profileId]);
  await conn.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,session_id)
    VALUES($1,$2,$3,$4,$5,'running',$6)`,
    [scope.id, profileId, conversationId, profile.context_revision, question, scope.sessionId],
  );
  return scope;
}
async function assets(scope: Scope) {
  return transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    assert.ok(turn);
    return (await familyContext(client, scope, turn)).savedArtwork;
  });
}
async function allowImages(enabled: boolean) {
  const rules = scopedDb(profile, admin);
  assert.equal(
    (await rules.query("UPDATE households SET allow_images=$1 WHERE id=$2", [enabled, lab.house])).rowCount,
    1,
  );
}
async function history(scope: Scope) {
  return transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    assert.ok(turn);
    return readProjectInputs(client, scope, turn, null);
  });
}
try {
  for (const kind of ["generate_image", "pdf"]) {
    const original = await newTurn(profile, home, "Make a coloring sheet with a triangle.");
    assert.ok(
      (
        await applyFamilyDecision(original, "answer", {
          kind,
          title: "Triangle sheet",
          text: "",
          prompt: "A bold outline of a triangle on white paper.",
        })
      ).ok,
    );
    const conn = scopedDb(profile);
    // The first tick claims the job. Stopping waits for that tick to finish.
    const stop = startFamilyMediaWorker();
    await stop();
    const {
      rows: [item],
    } = await conn.query("SELECT status FROM family_items WHERE id=$1", [original.id]);
    assert.equal(item?.status, "ready");
    const before = generations;
    const follow = await newTurn(profile, home, "Put that exact triangle in a packet.");
    assert.ok((await assets(follow)).some((a) => a.id === original.id));
    const command = { kind: "project", artworkId: original.id, title: "Triangle packet", output: "pdf" };
    const denied = await newTurn(other, foreign, "Put that picture in a packet.");
    assert.equal((await assets(denied)).length, 0);
    const readsBefore = reads;
    assert.ok((await applyFamilyDecision(denied, "answer", command)).ok);
    assert.equal(reads, readsBefore);
    assert.equal(
      (await scopedDb(other).query("SELECT id FROM turns WHERE origin_turn_id=$1", [denied.id])).rowCount,
      0,
    );

    await transaction(async (client) => {
      assert.ok(await liveTurn(client, follow));
      await client.query("SAVEPOINT disable_artwork");
      await setProfileScope(client, profile, admin);
      assert.equal(
        (await client.query("UPDATE households SET allow_images=false WHERE id=$1", [lab.house])).rowCount,
        1,
      );
      // The question survives a capability change. Recheck the grant at
      // the actual handoff, before reading any bytes from storage.
      assert.equal((await liveTurn(client, follow))?.allow_images, false);
      assert.ok(await startProject(client, follow, command));
      assert.equal(
        (await client.query("SELECT id FROM turns WHERE origin_turn_id=$1", [follow.id])).rowCount,
        0,
      );
      assert.equal(reads, readsBefore);
      await client.query("ROLLBACK TO disable_artwork");
    });
    assert.ok((await applyFamilyDecision(follow, "answer", command)).ok);
    const {
      rows: [child],
    } = await conn.query("SELECT id,conversation_id,checkpoint_images FROM turns WHERE origin_turn_id=$1", [
      follow.id,
    ]);
    assert.equal(child.checkpoint_images, true);
    const {
      rows: [file],
    } = await conn.query("SELECT name,content,requires_images FROM chat_files WHERE turn_id=$1", [child.id]);
    assert.equal(file.requires_images, true);
    const {
      rows: [saved],
    } = await conn.query<{ media_object_key: string }>(
      "SELECT media_object_key FROM family_items WHERE id=$1 AND status='ready'",
      [original.id],
    );
    const key = saved?.media_object_key;
    assert.ok(
      key?.startsWith(`sammy/${profile}/${original.id}-`) && key.endsWith(kind === "pdf" ? ".pdf" : ".webp"),
    );
    assert.ok(Buffer.isBuffer(file.content));
    assert.deepEqual(file.content, objects.get(key));
    assert.equal(generations, before);
    assert.equal(reads, readsBefore + 1);
    if (kind === "pdf") assert.equal(file.content.subarray(0, 4).toString(), "%PDF");

    // An owner can revoke access between acceptance and the first worker.
    await transaction(async (client) => {
      await setProfileScope(client, profile, admin);
      await client.query("SAVEPOINT revoke_accepted");
      await client.query("UPDATE households SET allow_images=false WHERE id=$1", [lab.house]);
      assert.equal(
        (await client.query("SELECT status FROM turns WHERE id=$1", [child.id])).rows[0].status,
        "cancelled",
      );
      assert.equal(
        (await client.query("SELECT status FROM family_items WHERE id=$1", [original.id])).rows[0].status,
        "ready",
      );
      await client.query("ROLLBACK TO revoke_accepted");
    });

    // Identical uploads retain their own access rules in later history.
    await lab.owner.query("UPDATE turns SET status='complete',answer='Ready',answered_at=now() WHERE id=$1", [
      child.id,
    ]);
    const upload = await newTurn(profile, child.conversation_id, "Here is my attachment.");
    await conn.query("INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,$3,$4)", [
      profile,
      upload.id,
      file.name,
      file.content,
    ]);
    await conn.query("UPDATE turns SET status='complete',answer='Received',answered_at=now() WHERE id=$1", [
      upload.id,
    ]);
    const next = await newTurn(profile, child.conversation_id, "Continue the project.");
    assert.deepEqual((await history(next)).map((f) => f.requires_images).sort(), [false, true]);
    await allowImages(false);
    assert.deepEqual(
      (await history(next)).map((f) => f.requires_images),
      [false],
    );
    await conn.query("UPDATE turns SET status='cancelled' WHERE id=$1", [next.id]);
    await allowImages(true);

    // An amendment and its exact retry need the same grant, even when
    // the original request had no image and the retry names no picture.
    const plain = await newTurn(profile, home, "Start a new guide.");
    assert.ok(
      (await applyFamilyDecision(plain, "answer", { kind: "project", title: "Guide", newProject: true })).ok,
    );
    const {
      rows: [job],
    } = await conn.query("SELECT id,conversation_id,checkpoint_images FROM turns WHERE origin_turn_id=$1", [
      plain.id,
    ]);
    assert.equal(job.checkpoint_images, false);
    const edit = await newTurn(profile, home, "Add the triangle.");
    assert.ok((await applyFamilyDecision(edit, "answer", { ...command, threadId: job.conversation_id })).ok);
    assert.equal(
      (await conn.query("SELECT checkpoint_images FROM turns WHERE id=$1", [job.id])).rows[0].checkpoint_images,
      true,
    );
    await lab.owner.query("UPDATE turns SET status='failed' WHERE id=$1", [job.id]);
    await allowImages(false);
    const again = await newTurn(profile, job.conversation_id, "Try again.");
    await transaction(async (client) => {
      const pin = await retryCandidate(client, again);
      assert.equal(pin?.failed_id, job.id);
      assert.ok(await retryFailedProject(client, again, pin));
    });
    assert.match(
      (await conn.query("SELECT answer FROM turns WHERE id=$1", [again.id])).rows[0].answer,
      /image access/i,
    );
    assert.equal((await conn.query("SELECT FROM turns WHERE origin_turn_id=$1", [again.id])).rowCount, 0);
    await allowImages(true);
    console.log(
      "Passed",
      kind,
      "reuse, revocation, ordinary upload history, amendment and retry permissions, and sibling isolation.",
    );
  }
  assert.equal(generations, 2);
} finally {
  mock.restoreAll();
  await lab.close();
}
