import assert from "node:assert/strict";
import test from "node:test";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import sharp from "sharp";
import { db } from "./db";
import { mediaAnswer, mediaReceipts } from "./media-status";
import { printableRecipeFooter, recipeFooter } from "./family-recipe";
import { startFamilyMediaWorker } from "./family-media";

test("media status replaces only the queue receipt and keeps recipe content", () => {
  const failed = { kind: "pdf", status: "failed" } as const;
  assert.match(mediaAnswer(mediaReceipts.pdf, failed), /couldn’t finish/);
  assert.equal(mediaAnswer("Soup\n\n" + printableRecipeFooter, failed), "Soup\n\n" + recipeFooter);
  assert.equal(mediaAnswer("Other text", failed), "Other text");
  assert.equal(mediaAnswer(null, failed), null);
});

const profile = "5995e2dc-8c31-4c86-8551-fd5630f54dfa";
const id = "ee05f03a-d5aa-42cd-88bb-32323df18392";

test("media retries reuse the reviewed generation and upload outside transactions", async (t) => {
  for (const [key, value] of Object.entries({
    DO_INFERENCE_API_KEY: "fixture",
    SPACES_REGION: "sfo3",
    SPACES_BUCKET: "fixture",
    SPACES_ACCESS_KEY_ID: "fixture",
    SPACES_SECRET_ACCESS_KEY: "fixture",
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const picture = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#36c" } })
    .png()
    .toBuffer();
  const item = {
    kind: "image",
    body: null,
    status: "pending",
    attempts: 0,
    job_input: "A blue toy shark",
    origin: "generated",
    title: "Toy shark",
    media_generation_started: false,
    media_draft: null as Buffer | null,
    media_draft_description: null as string | null,
    media_draft_source: null,
    media_reviewed: false,
    media_object_key: null,
  };
  let generated = 0,
    reviewed = 0,
    uploaded = 0,
    openTransactions = 0,
    cleaned = 0;
  let staleUpload: string | undefined;
  const uploadKeys = new Set<string>();
  let cleanupDue = false;
  let revokeDuringUpload = false;
  let allowImages = true;
  let rejection = "";
  let failure: unknown;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /^https:\/\/inference\.do-ai\.run\/v1\//);
    const { model } = JSON.parse(String(options.body));
    if (url.endsWith("/images/generations")) {
      generated++;
      if (rejection === "rate") return new Response(null, { status: 429 });
      if (rejection === "timeout") throw new DOMException("No response", "TimeoutError");
      if (rejection)
        return Response.json({ error: { code: rejection, message: "private example" } }, { status: 400 });
      return Response.json({ model, data: [{ b64_json: picture.toString("base64") }] });
    }
    assert.match(url, /\/chat\/completions$/);
    reviewed++;
    return reviewed === 1
      ? new Response(null, { status: 503 })
      : Response.json({ model, choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
  });
  t.mock.method(S3Client.prototype, "send", async (command: PutObjectCommand | DeleteObjectCommand) => {
    assert.equal(openTransactions, 0);
    if (command instanceof DeleteObjectCommand) {
      assert.equal(command.input.Key, staleUpload);
      cleaned++;
      return {};
    }
    assert.equal(command.input.ACL, "private");
    assert.deepEqual(command.input.Body, item.media_draft);
    uploaded++;
    if (uploaded === 1) {
      staleUpload = command.input.Key;
      throw new Error("fake storage outage");
    }
    if (revokeDuringUpload) {
      staleUpload = command.input.Key;
      allowImages = false;
    }
    return {};
  });
  t.mock.method(db, "query", async (query: string, values: string[]) => {
    if (query.includes("sammy_claim_image")) {
      if (item.status !== "pending") return { rows: [] };
      return { rows: [{ item_id: id, owner_profile: profile, claim: `claim-${++item.attempts}` }] };
    }
    if (query.includes("sammy_claim_media_cleanup")) {
      return { rows: cleanupDue && staleUpload ? [{ object_key: staleUpload, claim: "cleanup" }] : [] };
    }
    if (query.includes("sammy_finish_media_cleanup")) {
      assert.equal(values[0], staleUpload);
      uploadKeys.delete(values[0]);
      staleUpload = undefined;
      return { rows: [] };
    }
    assert.fail(query);
  });
  t.mock.method(db, "connect", async () => ({
    async query(query: string, values: unknown[] = []) {
      if (query === "BEGIN") openTransactions++;
      else if (query === "COMMIT" || query === "ROLLBACK") openTransactions--;
      else if (query.includes("AS restricted")) return { rows: [{ restricted: true }] };
      else if (query.includes("AS models")) return { rows: [{ models: {} }] };
      else if (query.includes("FROM profiles"))
        return { rows: [{ allow_images: allowImages, allow_web: true, allow_workspace: true }] };
      else if (query.includes("SELECT kind,body")) return { rows: [{ ...item }] };
      else if (query.includes("SET media_generation_started=false")) item.media_generation_started = false;
      else if (query.includes("SET media_generation_started=true")) item.media_generation_started = true;
      else if (query.includes("SET media_draft=")) {
        item.media_draft = values[2] as Buffer;
        item.media_draft_description = values[3] as string;
      } else if (query.includes("SET media_reviewed=true")) item.media_reviewed = true;
      else if (query.includes("INSERT INTO media_upload_cleanup")) uploadKeys.add(values[3] as string);
      else if (query.includes("DELETE FROM media_upload_cleanup"))
        assert.ok(uploadKeys.delete(values[0] as string));
      else if (query.includes("SET status='ready'")) {
        for (const variant of values.slice(5, 7))
          assert.equal((await sharp(variant as Buffer).metadata()).format, "jpeg");
        assert.deepEqual(values.slice(7), [null, null]);
        item.status = "ready";
      } else if (query.includes("SET status=CASE")) {
        if (values[2]) {
          item.status = "failed";
          failure = values[3];
        }
      } else if (!query.includes("UPDATE turns") && !query.includes("INSERT INTO profile_usage_events"))
        assert.fail(query);
      return { rowCount: 1, rows: [] };
    },
    release() {},
  }));
  for (let run = 0; run < 3; run++) await startFamilyMediaWorker()();
  assert.deepEqual([generated, reviewed, uploaded, item.status], [1, 2, 2, "ready"]);
  assert.equal(uploadKeys.size, 1);
  cleanupDue = true;
  await startFamilyMediaWorker()();
  assert.equal(cleaned, 1);
  assert.equal(uploadKeys.size, 0);

  item.status = "pending";
  item.attempts = 0;
  revokeDuringUpload = true;
  cleanupDue = false;
  await startFamilyMediaWorker()();
  assert.equal(item.status, "failed");
  assert.equal(uploadKeys.size, 1);
  assert.equal(generated, 1);
  cleanupDue = true;
  await startFamilyMediaWorker()();
  assert.equal(cleaned, 2);
  const events: string[] = [];
  t.mock.method(console, "warn", (message: string) => {
    events.push(message);
  });
  Object.assign(item, {
    kind: "pdf",
    status: "pending",
    media_draft: null,
    media_reviewed: false,
    media_generation_started: false,
    attempts: 0,
  });
  allowImages = true;
  rejection = "content_policy_violation";
  await startFamilyMediaWorker()();
  await startFamilyMediaWorker()();
  assert.deepEqual([item.status, item.attempts, generated, failure], ["failed", 1, 2, "policy"]);
  assert.match(events.join(""), /"status":400/);
  assert.doesNotMatch(events.join(""), /private example|blue toy|fixture/);
  Object.assign(item, { status: "pending", media_generation_started: true, attempts: 1 });
  await startFamilyMediaWorker()();
  assert.deepEqual([item.status, generated, failure], ["failed", 2, "unconfirmed"]);
  rejection = "timeout";
  Object.assign(item, { status: "pending", media_generation_started: false, attempts: 0 });
  await startFamilyMediaWorker()();
  await startFamilyMediaWorker()();
  assert.deepEqual([item.status, item.attempts, generated, failure], ["failed", 1, 3, "unconfirmed"]);
  assert.match(
    mediaAnswer(mediaReceipts.pdf, { kind: "pdf", status: "failed", failure: "unconfirmed" }),
    /didn’t request it again.*new one/,
  );
  rejection = "rate";
  Object.assign(item, { status: "pending", media_generation_started: false, attempts: 0 });
  await startFamilyMediaWorker()();
  assert.deepEqual([item.status, item.media_generation_started, generated], ["pending", false, 4]);
  rejection = "unsupported_parameter";
  await startFamilyMediaWorker()();
  assert.deepEqual([item.status, item.attempts, generated, failure], ["failed", 2, 5, "rejected"]);
  for (const code of ["unsupported_parameter", "private example"]) {
    rejection = code;
    Object.assign(item, { status: "pending", media_generation_started: false, attempts: 0 });
    await startFamilyMediaWorker()();
    assert.deepEqual([item.status, item.attempts, failure], ["failed", 1, "rejected"]);
    assert.equal(JSON.parse(events.at(-1)!).category, code === "unsupported_parameter" ? "parameter" : "http");
  }
  assert.doesNotMatch(events.join(""), /private example|blue toy|fixture/);
  assert.equal(uploadKeys.size, 0);
});
