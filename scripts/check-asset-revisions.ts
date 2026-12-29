import { fictionalProjectSettings } from "./fixtures/services";
import { createFixtureAccount } from "./fixtures/account.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { documentFormat } from "../lib/work-intent";
import { routeDeliverable } from "../lib/project-routing";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import sharp from "sharp";
import { GET as versionsRoute, POST as copyRoute } from "../app/api/asset-versions/route";
import { directTurnScope } from "../lib/agent-binding";
import { enqueueBrowserTurn } from "../lib/browser-turn-worker";
import { workspaceWorkerScope } from "../lib/project-worker-lease";
import { invalidateProfileContext, lockProfile } from "../lib/household";
import { findAsset } from "../lib/revisable-assets";
import { getAuth } from "../lib/auth";
import { db, transaction } from "../lib/db";
import { scopedDb } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { familyContext, familyToolsAvailable, liveTurn, type Scope } from "../lib/family-context";
import { readSavedItems } from "../lib/family-content";
import { startFamilyMediaWorker } from "../lib/family-media";
import { renderFamilyPdf } from "../lib/family-pdf";
import { renderProjectPdf } from "../lib/project-pdf";
import { selectedProjectCheckpoint } from "../lib/project-draft";
import { retryFailedProject, startProject } from "../lib/project-threads";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  process.env.SAMMY_TEST_SIGNUP !== "1" ||
  !process.env.SAMMY_TEST_DB_OWNER
)
  throw new Error("Use the isolated Unix-socket database instructions in docs/development/testing.md.");

fictionalProjectSettings();
Object.assign(process.env, {
  DO_INFERENCE_API_KEY: "fixture",
  OPENAI_API_KEY: "fixture",
  SPACES_BUCKET: "fixture",
  SPACES_REGION: "nyc3",
  SPACES_ACCESS_KEY_ID: "fixture",
  SPACES_SECRET_ACCESS_KEY: "fixture",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
});
const originalPhoto = await sharp({ create: { width: 96, height: 64, channels: 3, background: "#983030" } })
  .png()
  .toBuffer();
const editedPhoto = await sharp({ create: { width: 96, height: 64, channels: 3, background: "#306030" } })
  .webp()
  .toBuffer();
const objects = new Map<string, Buffer>();
let expectedSource: Buffer;
let generationRoute = { host: "inference.do-ai.run", model: "openai-gpt-image-2" };
let editModel = "gpt-image-2.6-sunburst";
let generations = 0,
  edits = 0,
  comparisons = 0;
mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
  const body = JSON.parse(String(options.body));
  if (url.endsWith("/images/generations")) {
    assert.equal(new URL(url).host, generationRoute.host);
    assert.equal(body.model, generationRoute.model);
    generations++;
    return Response.json({ model: body.model, data: [{ b64_json: originalPhoto.toString("base64") }] });
  }
  if (url.endsWith("/images/edits")) {
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    assert.equal(body.model, editModel);
    const source = Buffer.from(body.images[0].image_url.split(",")[1], "base64");
    assert.deepEqual(await sharp(source).raw().toBuffer(), await sharp(expectedSource).raw().toBuffer());
    assert.match(body.prompt, /green/);
    edits++;
    return Response.json({ data: [{ b64_json: editedPhoto.toString("base64") }] });
  }
  assert.match(url, /\/chat\/completions$/);
  let content = "ALLOW";
  const instruction = String(body.messages[0].content);
  if (instruction.includes("Describe the actual photo")) content = "A red geometric tile.";
  if (instruction.includes("first image is the original")) {
    assert.equal(
      body.messages[1].content.filter((item: { type: string }) => item.type === "image_url").length,
      2,
    );
    comparisons++;
  }
  return Response.json({ model: body.model, choices: [{ finish_reason: "stop", message: { content } }] });
});
mock.method(
  S3Client.prototype,
  "send",
  async (command: GetObjectCommand | PutObjectCommand | DeleteObjectCommand) => {
    const key = command.input.Key!;
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.ACL, "private");
      objects.set(key, Buffer.from(command.input.Body as Buffer));
      return {};
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(key);
      return {};
    }
    assert.ok(objects.has(key), "Only fixture assets may be read");
    return { Body: { transformToWebStream: () => new Response(new Uint8Array(objects.get(key)!)).body } };
  },
);

const schema = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await schema.connect();
const household = randomUUID(),
  profile = randomUUID(),
  sibling = randomUUID();
async function newTurn(profileId: string, conversationId: string, question: string) {
  const scope: Scope = { profileId, sessionId: directTurnScope(profileId), id: randomUUID() };
  await schema.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,session_id,family_display_question)
     SELECT $1,id,$2,context_revision,$3,'running',$4,$3 FROM profiles WHERE id=$5`,
    [scope.id, conversationId, question, scope.sessionId, profileId],
  );
  return scope;
}
async function research(scope: Scope, command: Record<string, unknown>) {
  const response = await applyFamilyDecision(scope, "research", command);
  assert.equal(response.status, 200);
  return response.json();
}
async function saved(scope: Scope) {
  const {
    rows: [row],
  } = await schema.query("SELECT status,media_object_key,body FROM family_items WHERE id=$1", [scope.id]);
  assert.equal(row?.status, "ready");
  assert.ok(objects.has(row.media_object_key));
  return objects.get(row.media_object_key)!;
}
async function login(role: "owner" | "member", member: string | null) {
  const auth = getAuth();
  const email = randomUUID() + "@example.test",
    password = randomUUID();
  const { user } = await createFixtureAccount({ email, password, name: "Asset Fixture" });
  await schema.query("INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES($1,$2,$3,$4)", [
    household,
    user.id,
    role,
    member,
  ]);
  const session = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = session.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  assert.ok(cookie);
  return { user: user.id, headers: { cookie } };
}

try {
  await schema.query("INSERT INTO households(id,allow_images,allow_workspace) VALUES($1,true,true)", [
    household,
  ]);
  for (const id of [profile, sibling]) {
    await schema.query(
      "INSERT INTO profiles(id,name,household_id,conversation_mode) VALUES($1,$2,$3,'managed')",
      [id, "Asset " + id.slice(0, 8), household],
    );
  }
  const member = await login("member", profile),
    other = await login("member", sibling),
    admin = await login("owner", null);
  const chats = await schema.query<{ profile_id: string; id: string }>(
    "SELECT profile_id,id FROM conversations WHERE profile_id=ANY($1) AND is_main",
    [[profile, sibling]],
  );
  const main = chats.rows.find((row) => row.profile_id === profile)!.id;
  const foreign = chats.rows.find((row) => row.profile_id === sibling)!.id;
  const older = randomUUID();
  await schema.query("INSERT INTO conversations(id,profile_id) VALUES($1,$2)", [older, profile]);

  const original = await newTurn(profile, older, "Make a picture of a cardinal badge.");
  assert.ok(
    (
      await applyFamilyDecision(original, "answer", {
        kind: "generate_image",
        title: "Cardinal badge",
        prompt: "A red badge.",
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  const originalBytes = await saved(original);
  expectedSource = originalBytes;
  const ref = "media:" + original.id;
  const change = await newTurn(profile, main, "Make the cardinal badge green.");
  const lookup = await research(change, { kind: "asset_search", query: "cardinal badge" });
  assert.deepEqual(
    lookup.assets.map((asset: { ref: string }) => asset.ref),
    [ref],
  );
  assert.equal((await research(change, { kind: "asset_inspect", assetRef: ref })).asset.width, 96);
  await transaction(async (client) => {
    const turn = await liveTurn(client, change);
    assert.ok(turn);
    const voice = await familyToolsAvailable(client, profile, { ...turn, voice: true });
    assert.ok(voice.tools.asset_search && voice.tools.edit_photo && voice.tools.edit_pdf);
    assert.match(voice.tools.edit_photo, /operation.type generate/);
  });
  const photoEdit = {
    kind: "edit_photo",
    assetRef: ref,
    operation: { type: "generate", prompt: "Make the badge green." },
  };
  assert.ok((await applyFamilyDecision(change, "answer", photoEdit)).ok);
  assert.equal((await applyFamilyDecision(change, "answer", photoEdit)).status, 409);
  assert.equal((await db.query("SELECT * FROM public.sammy_claim_image()")).rowCount, 0);
  assert.equal((await db.query("SELECT * FROM public.sammy_claim_image(true)")).rowCount, 0);
  await startFamilyMediaWorker()();
  const revised = await saved(change);
  assert.notDeepEqual(revised, originalBytes);
  assert.deepEqual(await saved(original), originalBytes);
  assert.deepEqual([generations, edits, comparisons], [1, 1, 1]);
  // The key exists, but the accepted turn's editor has since been retired.
  // Preserve local operations and reject generation before queueing work.
  const staleEdit = await newTurn(profile, main, "Change the badge again.");
  await schema.query("UPDATE turns SET model_settings=$2 WHERE id=$1", [
    staleEdit.id,
    { imageEdit: "direct:retired-editor" },
  ]);
  await transaction(async (client) => {
    const turn = await liveTurn(client, staleEdit);
    assert.ok(turn);
    const available = await familyToolsAvailable(client, profile, turn);
    assert.match(available.tools.edit_photo, /crop/);
    assert.doesNotMatch(available.tools.edit_photo, /operation.type generate/);
  });
  assert.ok((await applyFamilyDecision(staleEdit, "answer", photoEdit)).ok);
  const declined = (await schema.query("SELECT answer FROM turns WHERE id=$1", [staleEdit.id])).rows[0];
  assert.match(declined.answer, /photo editor isn’t connected/);
  assert.equal((await schema.query("SELECT FROM family_items WHERE id=$1", [staleEdit.id])).rowCount, 0);
  const versionUrl = "http://localhost/api/asset-versions?" + new URLSearchParams({ profile, asset: ref });
  const list = (actor: typeof member) => versionsRoute(new Request(versionUrl, { headers: actor.headers }));
  assert.equal((await list(other)).status, 404);
  for (const actor of [member, admin]) {
    const response = await list(actor);
    assert.equal(response.status, 200);
    const { original: root, versions } = await response.json();
    assert.equal(root, ref);
    assert.deepEqual(
      versions.map((item: { ref: string }) => item.ref),
      ["media:" + change.id, ref],
    );
    assert.equal(versions[0].parent, ref);
  }

  async function copyAsset(source: string, operation: "fork" | "restore", requestId = randomUUID()) {
    const response = await copyRoute(
      new Request(versionUrl, {
        method: "POST",
        headers: { ...member.headers, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ profile, requestId, ref: source, operation }),
      }),
    );
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    const {
      rows: [item],
    } = await schema.query("SELECT id,media_object_key FROM family_items WHERE id=$1", [data.ref.slice(6)]);
    assert.ok(item && objects.has(item.media_object_key));
    return { ...data, key: item.media_object_key };
  }
  const requestId = randomUUID();
  const copy = await copyAsset(ref, "fork", requestId);
  assert.equal(copy.number, 1);
  assert.deepEqual(objects.get(copy.key), originalBytes);
  const count = objects.size;
  assert.deepEqual(await copyAsset(ref, "fork", requestId), copy);
  assert.equal(objects.size, count);
  assert.notEqual(
    copy.key,
    (await schema.query("SELECT media_object_key FROM family_items WHERE id=$1", [original.id])).rows[0]
      .media_object_key,
  );
  assert.equal(
    (await schema.query("SELECT FROM media_upload_cleanup WHERE object_key=$1", [copy.key])).rowCount,
    0,
  );

  const uploaded = randomUUID();
  const upload = await newTurn(profile, main, "Here’s my photo.");
  await schema.query(
    "INSERT INTO chat_files(id,profile_id,turn_id,name,content) VALUES($1,$2,$3,'My photo.png',$4)",
    [uploaded, profile, upload.id, originalPhoto],
  );
  const uploadRef = "file:" + uploaded;
  const info = await transaction(async (client) => {
    const turn = await liveTurn(client, upload);
    assert.ok(turn);
    return familyContext(client, upload, turn);
  });
  assert.ok(info.recentAssets?.some((item) => item.ref === uploadRef));
  assert.ok(
    (
      await applyFamilyDecision(upload, "answer", {
        kind: "edit_photo",
        assetRef: uploadRef,
        operation: { type: "crop", left: 0, top: 0, width: 24, height: 12 },
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  assert.equal((await sharp(await saved(upload)).metadata()).width, 24);
  const photoVersions = await versionsRoute(
    new Request(
      "http://localhost/api/asset-versions?" + new URLSearchParams({ profile, asset: "media:" + upload.id }),
      { headers: member.headers },
    ),
  );
  assert.deepEqual(
    (await photoVersions.json()).versions.map((v: { number: number }) => v.number),
    [2, 1],
  );
  assert.equal(edits, 1);

  const denied = await newTurn(sibling, foreign, "Change the cardinal badge.");
  assert.deepEqual((await research(denied, { kind: "asset_search", query: "cardinal badge" })).assets, []);
  assert.equal(
    (await research(denied, { kind: "asset_inspect", assetRef: ref })).message,
    "That item is unavailable.",
  );
  assert.ok((await applyFamilyDecision(denied, "answer", photoEdit)).ok);
  assert.equal((await schema.query("SELECT 1 FROM family_items WHERE id=$1", [denied.id])).rowCount, 0);
  const explicit = await newTurn(profile, main, "Change this exact photo.");
  await schema.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [explicit.id, uploadRef]);
  await transaction(async (client) => {
    assert.ok(await liveTurn(client, explicit));
    await enqueueBrowserTurn(client, profile, explicit.id);
  });
  assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns()")).rowCount, 0);
  assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(true)")).rowCount, 0);
  assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(true,true)")).rowCount, 0);
  assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(2)")).rowCount, 0);
  assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(4)")).rowCount, 0);
  assert.equal(
    (await db.query("SELECT * FROM public.sammy_due_browser_turns(5)")).rows[0]?.turn_id,
    explicit.id,
  );
  assert.ok((await applyFamilyDecision(explicit, "answer", photoEdit)).ok);
  assert.equal((await schema.query("SELECT 1 FROM family_items WHERE id=$1", [explicit.id])).rowCount, 0);

  // A stale proposal can contain a redraw even when the member selected
  // the original. Inspect actual PDF image objects after the media worker.
  const photoPdf = async (choice: "existing" | "exclude", selected: string) => {
    const question =
      choice === "existing"
        ? "Use my original photo in a PDF. No extra pictures."
        : "Include my photograph. Actually, leave the whole handout free of images.";
    const scope = await newTurn(profile, main, question);
    await schema.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [scope.id, selected]);
    const context = await transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      assert.ok(turn);
      return familyContext(client, scope, turn);
    });
    const proposal = {
      kind: "pdf",
      title: "By the water",
      text: choice === "existing" ? "" : "A peaceful day.",
      prompt: "Draw a sailboat",
    };
    const format = documentFormat({ ...proposal, illustrations: choice === "existing" ? "original" : "none" });
    const routed = routeDeliverable(proposal, context, format);
    assert.equal(routed.kind, "pdf");
    assert.ok(
      (
        await applyFamilyDecision(scope, "answer", routed, undefined, undefined, undefined, undefined, {
          format,
        })
      ).ok,
    );
    return scope;
  };
  const before = [generations, edits];
  for (const [choice, selected] of [
    ["existing", uploadRef],
    ["existing", ref],
    ["exclude", ref],
  ] as const) {
    const page = await photoPdf(choice, selected);
    if (choice === "existing")
      assert.equal((await db.query("SELECT * FROM public.sammy_claim_image(true,2)")).rowCount, 0);
    await startFamilyMediaWorker()();
    const pdf = await PDFDocument.load(await saved(page));
    const images = pdf.context
      .enumerateIndirectObjects()
      .filter(
        ([, obj]) => obj instanceof PDFRawStream && obj.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"),
      );
    assert.equal(images.length, choice === "existing" ? 1 : 0);
    const {
      rows: [item],
    } = await schema.query("SELECT pdf_illustration,job_input,origin FROM family_items WHERE id=$1", [page.id]);
    assert.equal(item.job_input, null);
    assert.equal(item.origin, null);
    if (choice === "existing")
      assert.deepEqual(
        await sharp(item.pdf_illustration).raw().toBuffer(),
        await sharp(selected === ref ? originalBytes : originalPhoto)
          .raw()
          .toBuffer(),
      );
    else assert.equal(item.pdf_illustration, null);
    assert.deepEqual([generations, edits], before);
  }
  // A designed PDF may already have a project proposal. The helper gets
  // only the permitted source and no tools for additional pictures.
  for (const choice of ["existing", "exclude"] as const) {
    const scope = await newTurn(
      profile,
      main,
      choice === "existing"
        ? "Design a handout with only my original photograph."
        : "Design a handout without any pictures.",
    );
    await schema.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [scope.id, uploadRef]);
    const context = await transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      assert.ok(turn);
      return familyContext(client, scope, turn);
    });
    const proposal = {
      kind: "project",
      output: "pdf",
      title: "Handout",
      assetRef: uploadRef,
      artworkId: original.id,
      reviseAsset: true,
    };
    const format = documentFormat({ ...proposal, illustrations: choice === "existing" ? "original" : "none" });
    const command = routeDeliverable(proposal, context, format);
    assert.ok(
      (
        await applyFamilyDecision(scope, "answer", command, undefined, undefined, undefined, undefined, {
          format,
        })
      ).ok,
    );
    const {
      rows: [child],
    } = await schema.query("SELECT id,asset_ref,requested_output FROM turns WHERE origin_turn_id=$1", [
      scope.id,
    ]);
    assert.equal(child.asset_ref, choice === "existing" ? uploadRef : null);
    assert.equal(child.requested_output, "pdf");
    const inputs = await schema.query("SELECT content FROM chat_files WHERE turn_id=$1", [child.id]);
    assert.deepEqual(inputs.rows, choice === "existing" ? [{ content: originalPhoto }] : []);
    await transaction(async (client) => {
      const turn = await liveTurn(client, { ...scope, id: child.id });
      assert.ok(turn);
      const available = await familyToolsAvailable(client, profile, turn);
      assert.equal(available.tools.generate_image, undefined);
      assert.equal(available.tools.find_image, undefined);
    });
    await schema.query("UPDATE turns SET status='cancelled' WHERE id=$1", [child.id]);
  }
  const lostSource = await photoPdf("existing", uploadRef);
  await schema.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [upload.id]);
  await startFamilyMediaWorker()();
  assert.equal(
    (await schema.query("SELECT status FROM family_items WHERE id=$1", [lostSource.id])).rows[0].status,
    "failed",
  );
  assert.deepEqual([generations, edits], before);
  await schema.query("UPDATE turns SET reply_withdrawn_at=NULL WHERE id=$1", [upload.id]);

  const revoked = await newTurn(profile, main, "Crop my uploaded photo.");
  assert.ok(
    (
      await applyFamilyDecision(revoked, "answer", {
        kind: "edit_photo",
        assetRef: uploadRef,
        operation: { type: "crop", left: 0, top: 0, width: 24, height: 12 },
      })
    ).ok,
  );
  await schema.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [upload.id]);
  await startFamilyMediaWorker()();
  assert.equal(
    (await schema.query("SELECT status FROM family_items WHERE id=$1", [revoked.id])).rows[0]?.status,
    "failed",
  );
  assert.equal(edits, 1);

  const plain = await newTurn(profile, older, "Make the picnic invitation for Sunday.");
  assert.ok(
    (
      await applyFamilyDecision(plain, "answer", {
        kind: "pdf",
        title: "Picnic invitation",
        text: "Sunday at noon. Bring a blanket.",
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  const pdfRef = "media:" + plain.id;
  const pdfEdit = await newTurn(profile, main, "Change the picnic invitation from Sunday to Saturday.");
  assert.ok(
    (
      await applyFamilyDecision(pdfEdit, "answer", {
        kind: "edit_pdf",
        assetRef: pdfRef,
        operation: { type: "replace", find: "Sunday", replacement: "Saturday" },
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  const revisedPages = await renderProjectPdf(await saved(pdfEdit));
  assert.match(revisedPages[0].text, /Saturday at noon\. Bring a blanket/);
  assert.match((await renderProjectPdf(await saved(plain)))[0].text, /Sunday/);
  const savedFiles = await readSavedItems(profile, member.user, { kind: "file" });
  assert.ok(savedFiles.items.some((item) => item.id === pdfEdit.id));
  assert.ok(!savedFiles.items.some((item) => item.id === plain.id));
  const restored = await copyAsset(pdfRef, "restore");
  assert.equal(restored.number, 3);
  assert.deepEqual(objects.get(restored.key), await saved(plain));
  assert.match((await renderProjectPdf(await saved(pdfEdit)))[0].text, /Saturday/);

  const project = randomUUID(),
    projectTurn = randomUUID(),
    originalFile = randomUUID();
  const design = await renderFamilyPdf("Camp poster", "Saturday at the lake");
  await schema.query(
    "INSERT INTO conversations(id,profile_id,project_title,family_display_title) VALUES($1,$2,'Camp poster','Camp poster')",
    [project, profile],
  );
  await schema.query(
    "INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,answer,status,session_id) VALUES($1,$2,$3,0,'Design the poster','Here is the poster.','complete',$4)",
    [projectTurn, profile, project, directTurnScope(profile)],
  );
  await schema.query(
    "INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name) VALUES($1,$2,$3,'poster.pdf',$4,true,true,'poster.pdf')",
    [originalFile, profile, projectTurn, design],
  );
  const designRef = "file:" + originalFile;
  const projectEdit = await newTurn(profile, main, "Update that camp poster to Sunday.");
  assert.ok(
    await transaction((client) =>
      startProject(
        client,
        projectEdit,
        { title: "Camp poster", assetRef: designRef, reviseAsset: true },
        undefined,
        "Camp poster",
      ),
    ),
  );
  const {
    rows: [child],
  } = await schema.query(
    "SELECT id,conversation_id,asset_ref,asset_root,requested_output FROM turns WHERE origin_turn_id=$1",
    [projectEdit.id],
  );
  assert.deepEqual(
    [child.conversation_id, child.asset_ref, child.asset_root, child.requested_output],
    [project, designRef, designRef, "pdf"],
  );
  const {
    rows: [input],
  } = await scopedDb(profile).query("SELECT content FROM chat_files WHERE turn_id=$1 AND position=0", [
    child.id,
  ]);
  assert.deepEqual(input?.content, design);
  await transaction(async (client) => {
    await client.query("SELECT set_config('sammy.workspace_worker','on',true)");
    assert.equal((await client.query("SELECT 1 FROM workspace_jobs WHERE turn_id=$1", [child.id])).rowCount, 0);
    await client.query("SELECT set_config('sammy.asset_worker','on',true)");
    assert.equal((await client.query("SELECT 1 FROM workspace_jobs WHERE turn_id=$1", [child.id])).rowCount, 0);
    await client.query("SELECT set_config('sammy.saved_followup_worker','on',true)");
    assert.equal((await client.query("SELECT 1 FROM workspace_jobs WHERE turn_id=$1", [child.id])).rowCount, 0);
    await client.query(workspaceWorkerScope);
    assert.equal((await client.query("SELECT 1 FROM workspace_jobs WHERE turn_id=$1", [child.id])).rowCount, 1);
  });

  const note = randomUUID(),
    link = randomUUID(),
    sheet = randomUUID();
  await schema.query(
    `INSERT INTO family_items(id,profile_id,kind,title,body,url)
    VALUES($1,$2,'note','Packing list','Bring the green tent.',NULL),
          ($3,$2,'link','Camp map',NULL,'https://example.test/camp')`,
    [note, profile, link],
  );
  const csv = Buffer.from("item,count\ntent,1\n");
  await schema.query(
    `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
    VALUES($1,$2,$3,'camp-list.csv',$4,true,true,'camp-list.csv')`,
    [sheet, profile, projectTurn, csv],
  );

  const gameThread = randomUUID(),
    oldRelease = randomUUID(),
    newRelease = randomUUID(),
    oldRom = randomUUID();
  const firstCartridge = Buffer.from("Verified game fixture, first release");
  await schema.query(
    "INSERT INTO conversations(id,profile_id,project_title,family_display_title) VALUES($1,$2,'Trail Game','Trail Game')",
    [gameThread, profile],
  );
  for (const release of [
    {
      id: oldRelease,
      item: oldRom,
      filename: "trail-v1.gb",
      bytes: firstCartridge,
      question: "Build a trail game.",
    },
    {
      id: newRelease,
      item: randomUUID(),
      filename: "trail-v2.gbc",
      bytes: Buffer.from("Later release"),
      question: "Add a second level.",
    },
  ]) {
    await schema.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,answer,family_display_answer,status,
      session_id,project_checkpoint,project_checkpoint_status,checkpoint_web,checkpoint_images)
      VALUES($1,$2,$3,0,$4,$4,$4,'complete',$5,$6,'complete',false,false)`,
      [release.id, profile, gameThread, release.question, directTurnScope(profile), release.bytes],
    );
    await schema.query(
      `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
      VALUES($1,$2,$3,$4,$5,true,true,$4)`,
      [release.item, profile, release.id, release.filename, release.bytes],
    );
  }

  async function selected(profileId: string, conversationId: string, reference: string, forProject = false) {
    const scope = await newTurn(profileId, conversationId, "Tell me about this item.");
    await schema.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [scope.id, reference]);
    const context = await transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      assert.ok(turn);
      return familyContext(client, scope, turn);
    });
    if (!forProject) await schema.query("UPDATE turns SET status='cancelled' WHERE id=$1", [scope.id]);
    return { scope, asset: context.selectedAsset };
  }
  const selectedNote = await selected(profile, main, "media:" + note);
  assert.deepEqual(selectedNote.asset, {
    ref: "media:" + note,
    title: "Packing list",
    kind: "note",
    text: "Bring the green tent.",
  });
  assert.deepEqual((await selected(sibling, foreign, "media:" + note)).asset, { unavailable: true });
  const selectedLink = await selected(profile, main, "media:" + link);
  assert.ok(
    selectedLink.asset && "url" in selectedLink.asset && selectedLink.asset.url === "https://example.test/camp",
  );
  const selectedSheet = await selected(profile, main, "file:" + sheet, true);
  assert.ok(
    selectedSheet.asset &&
      "filename" in selectedSheet.asset &&
      selectedSheet.asset.filename === "camp-list.csv",
  );
  assert.equal(
    (await research(selectedSheet.scope, { kind: "asset_search", assetKind: "file", query: "camp-list" }))
      .assets[0]?.ref,
    "file:" + sheet,
  );
  assert.ok(
    await transaction((client) =>
      startProject(
        client,
        selectedSheet.scope,
        { title: "Read list", answerOnly: true },
        undefined,
        "Read list",
      ),
    ),
  );
  assert.deepEqual(
    (
      await schema.query(
        `SELECT f.content FROM chat_files f JOIN turns t ON t.id=f.turn_id
    WHERE t.origin_turn_id=$1 AND f.position=0`,
        [selectedSheet.scope.id],
      )
    ).rows[0]?.content,
    csv,
  );

  const gameRef = `file:${oldRom}` as const;
  const selectedGame = await selected(profile, main, gameRef, true);
  assert.ok(
    selectedGame.asset && "threadId" in selectedGame.asset && selectedGame.asset.threadId === gameThread,
  );
  assert.deepEqual((await selected(sibling, foreign, gameRef)).asset, { unavailable: true });
  assert.ok(
    await transaction((client) =>
      startProject(client, selectedGame.scope, { brief: "Change the first level." }, undefined, "Trail Game"),
    ),
  );
  const {
    rows: [gameChild],
  } = await schema.query(
    "SELECT id,conversation_id,asset_ref,asset_root,requested_output FROM turns WHERE origin_turn_id=$1",
    [selectedGame.scope.id],
  );
  assert.deepEqual(
    [gameChild?.conversation_id, gameChild?.asset_ref, gameChild?.asset_root, gameChild?.requested_output],
    [gameThread, gameRef, gameRef, "gbc"],
  );
  const selectedRelease = await schema.query(
    `SELECT f.content,original.turn_id FROM chat_files f
    JOIN chat_files original ON original.id=$2 WHERE f.turn_id=$1 AND f.position=0`,
    [gameChild.id, oldRom],
  );
  assert.deepEqual(
    [selectedRelease.rows[0]?.turn_id, selectedRelease.rows[0]?.content],
    [oldRelease, firstCartridge],
  );

  const openAiFlare = { image: "direct:gpt-image-2.6-flare", imageEdit: "direct:gpt-image-2.6-flare" };
  const originalDirect = await newTurn(profile, main, "Make a diagram with a red badge.");
  await schema.query("UPDATE turns SET model_settings=$2 WHERE id=$1", [
    originalDirect.id,
    JSON.stringify(openAiFlare),
  ]);
  generationRoute = { host: "api.openai.com", model: "gpt-image-2.6-flare" };
  assert.ok(
    (
      await applyFamilyDecision(originalDirect, "answer", {
        kind: "generate_image",
        title: "Flare diagram",
        prompt: "A red badge.",
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  expectedSource = await saved(originalDirect);
  const directChange = await newTurn(profile, main, "Make the badge green.");
  await schema.query("UPDATE turns SET model_settings=$2 WHERE id=$1", [
    directChange.id,
    JSON.stringify(openAiFlare),
  ]);
  editModel = "gpt-image-2.6-flare";
  assert.ok(
    (
      await applyFamilyDecision(directChange, "answer", {
        ...photoEdit,
        assetRef: "media:" + originalDirect.id,
      })
    ).ok,
  );
  await startFamilyMediaWorker()();
  assert.notDeepEqual(await saved(directChange), expectedSource);
  assert.deepEqual([generations, edits, comparisons], [2, 2, 3]);
  const rules = scopedDb(profile, admin.user);
  await rules.query("UPDATE profiles SET quiet_start='21:00',quiet_end='07:00' WHERE id=$1", [profile]);
  await rules.query("UPDATE households SET allow_images=false WHERE id=$1", [household]);
  const assertEditable = async () => {
    const {
      rows: [job],
    } = await rules.query("SELECT status,context_revision FROM turns WHERE id=$1", [gameChild.id]);
    assert.deepEqual(job, { status: "running", context_revision: 0 });
    assert.deepEqual(
      (await rules.query("SELECT project_checkpoint FROM turns WHERE id=$1", [oldRelease])).rows[0]
        .project_checkpoint,
      firstCartridge,
    );
    assert.equal(
      (await findAsset(rules, { profileId: profile, revision: 0 }, `file:${oldRom}`))?.deliveryTurn,
      oldRelease,
    );
  };
  await assertEditable();
  await rules.query("UPDATE households SET allow_images=true WHERE id=$1", [household]);
  await assertEditable();
  await schema.query("UPDATE workspace_jobs SET illustrations=$2 WHERE turn_id=$1", [
    gameChild.id,
    { example: null },
  ]);
  await rules.query("UPDATE households SET allow_images=false WHERE id=$1", [household]);
  assert.equal(
    (await rules.query("SELECT status FROM turns WHERE id=$1", [gameChild.id])).rows[0].status,
    "cancelled",
  );
  await rules.query("UPDATE households SET allow_images=true WHERE id=$1", [household]);
  await transaction(async (client) => {
    await lockProfile(client, member.user, profile);
    await invalidateProfileContext(client, profile, "Later release");
  });
  // A remembered ID or a reference to the original from a newer version
  // does not let a tool reopen it without the member's selection.
  assert.equal(await findAsset(rules, { profileId: profile, revision: 1 }, gameRef), undefined);
  assert.equal(
    await findAsset(rules, { profileId: profile, revision: 1, selectedRef: `file:${randomUUID()}` }, gameRef),
    undefined,
  );
  // The picker must show the exact approved selection across a memory reset.
  // This does not authorize the other versions from the retired context.
  const reopened = await list(member);
  assert.equal(reopened.status, 200);
  assert.deepEqual(
    (await reopened.json()).versions.map((item: { ref: string }) => item.ref),
    [ref],
  );
  assert.equal((await list(other)).status, 404);
  const pickedPdf = await versionsRoute(
    new Request("http://localhost/api/asset-versions?" + new URLSearchParams({ profile, asset: designRef }), {
      headers: member.headers,
    }),
  );
  assert.equal(pickedPdf.status, 200);
  assert.deepEqual(
    (await pickedPdf.json()).versions.map((item: { ref: string }) => item.ref),
    [designRef],
  );
  const retained = await selected(profile, main, gameRef, true);
  assert.ok(retained.asset && "threadId" in retained.asset && retained.asset.threadId === gameThread);
  assert.ok("summary" in retained.asset && retained.asset.summary === null);
  assert.ok(
    await transaction((client) => startProject(client, retained.scope, { brief: "Revise the first level." })),
  );
  assert.equal(
    (await rules.query("SELECT conversation_id FROM turns WHERE origin_turn_id=$1", [retained.scope.id]))
      .rows[0]?.conversation_id,
    gameThread,
  );
  assert.equal(
    (await rules.query("SELECT retained_asset_revision FROM turns WHERE id=$1", [newRelease])).rows[0]
      .retained_asset_revision,
    null,
  );
  // Fail a revision of version one while version two is still on file.
  // A retry should reopen the progress, keep each input once and keep the
  // older selection even if progress requires a now-revoked tool.
  const editId = (await schema.query("SELECT id FROM turns WHERE origin_turn_id=$1", [retained.scope.id]))
    .rows[0].id;
  await schema.query(
    "INSERT INTO chat_files(profile_id,turn_id,name,position,content) VALUES($1,$2,'details.txt',1,$3)",
    [profile, editId, Buffer.from("level notes")],
  );
  await schema.query(
    "UPDATE turns SET status='failed',project_checkpoint=$2,checkpoint_web=false,checkpoint_images=true WHERE id=$1",
    [editId, Buffer.from("work in progress")],
  );
  const retry = await newTurn(profile, gameThread, "Try again.");
  assert.ok(await transaction((client) => retryFailedProject(client, retry)));
  const retried = (await schema.query("SELECT id FROM turns WHERE origin_turn_id=$1", [retry.id])).rows[0].id;
  assert.deepEqual(
    (await schema.query("SELECT name FROM chat_files WHERE turn_id=$1 ORDER BY position", [retried])).rows,
    [{ name: "trail-v1.gb" }, { name: "details.txt" }],
  );
  await transaction(async (client) => {
    await lockProfile(client, member.user, profile);
    const policy = { context_revision: 1, allow_web: true, allow_images: true };
    assert.equal(
      (await selectedProjectCheckpoint(client, profile, gameThread, oldRelease, policy, retried))?.id,
      editId,
    );
    await schema.query("UPDATE turns SET checkpoint_images=false,checkpoint_web=false WHERE id=$1", [
      oldRelease,
    ]);
    assert.equal(
      (
        await selectedProjectCheckpoint(
          client,
          profile,
          gameThread,
          oldRelease,
          { ...policy, allow_images: false },
          retried,
        )
      )?.id,
      oldRelease,
    );
  });
  assert.deepEqual((await selected(sibling, foreign, gameRef)).asset, { unavailable: true });
  console.log(
    "Passed quiet schedule edits, scoped revocation, memory isolation and exact released source retention.",
  );
  console.log(
    "Passed scoped asset follow-ups, exact game release handoff, photo and PDF revisions, and model routing for creation and edits.",
  );
} finally {
  mock.restoreAll();
  await schema.end();
  await db.end();
}
