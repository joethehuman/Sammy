import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { familyDecline, familyReviewUnavailable } from "./family-publication";
import { db } from "./db";
import { prepareManagedSay } from "./managed-primary";
import { readStreamContent } from "./decision-stream";
import { PreparedFamilyReview } from "./prepared-family-review";

const scope = { profileId: "", id: "first-turn", sessionId: "first-session" };
const revision = 4;
const reply = (verdict: string) =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content: verdict } }] });

function fakeReview(t: TestContext, responder: typeof fetch) {
  const previous = process.env.DO_INFERENCE_API_KEY;
  process.env.DO_INFERENCE_API_KEY = "local-only";
  t.after(() => {
    if (previous === undefined) delete process.env.DO_INFERENCE_API_KEY;
    else process.env.DO_INFERENCE_API_KEY = previous;
  });
  t.mock.method(db, "connect", async () => ({
    async query(sql: string) {
      if (sql.includes("sammy_household_models()")) return { rows: [{ models: {} }] };
      if (sql.includes(" AS restricted")) return { rows: [{ restricted: true }] };
      assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK)$/);
      return { rows: [] };
    },
    release() {},
  }));
  return t.mock.method(globalThis, "fetch", responder);
}

test("a complete streamed say starts private review before provider completion and is consumed once", async (t) => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  const fetch = fakeReview(t, async () => promise);
  const completed: number[] = [];
  const review = new PreparedFamilyReview(scope, revision, new AbortController().signal, undefined, (at) => {
    completed.push(at);
  });
  const candidate = prepareManagedSay((text) => review.prepare(text));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const send = (delta: object, finish_reason: string | null = null) => {
    const event = { choices: [{ delta, finish_reason }] };
    controller.enqueue(Buffer.from("data: " + JSON.stringify(event) + "\n\n"));
  };
  const stream = readStreamContent(body, candidate);
  send({ reasoning_content: '{"kind":"say","text":"private reasoning"}' });
  send({ content: '{"kind":"say","text":"The moon' });
  await waitForImmediate();
  assert.equal(fetch.mock.callCount(), 0);
  send({ content: ' reflects sunlight."}' });
  await waitForImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(completed, []);
  send({}, "stop");
  controller.close();
  const raw = await stream;
  assert.ok(raw);
  const committed = review.publishedText(scope, revision, JSON.parse(raw).text);
  resolve(reply("ALLOW"));
  assert.equal(await committed, "The moon reflects sunlight.");
  assert.equal(completed.length, 1);
  assert.ok(completed[0] <= performance.now());
  assert.equal(fetch.mock.callCount(), 1);
});

test("a changed candidate gets its own verdict; a superseded approval cannot publish it", async (t) => {
  const fetch = fakeReview(t, async (_input, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const { candidate } = JSON.parse(messages[1].content);
    return reply(candidate === "First text." ? "ALLOW" : "DECLINE");
  });
  const review = new PreparedFamilyReview(scope, revision, new AbortController().signal);
  review.prepare("First text.");
  await waitForImmediate();
  assert.equal(await review.publishedText(scope, revision, "Changed text."), familyDecline);
  assert.equal(fetch.mock.callCount(), 2);
});

test("scope, revision and cancellation fence a completed speculative verdict", async (t) => {
  const fetch = fakeReview(t, async () => reply("ALLOW"));
  const abort = new AbortController();
  const review = new PreparedFamilyReview(scope, revision, abort.signal);
  review.prepare("Checked.");
  await waitForImmediate();
  for (const changed of [
    { id: "new turn" },
    { profileId: "another profile" },
    { sessionId: "different session" },
  ])
    await assert.rejects(review.publishedText({ ...scope, ...changed }, revision, "Checked."), /Stale/);
  await assert.rejects(review.publishedText(scope, revision + 1, "Checked."), /Stale/);
  abort.abort();
  await assert.rejects(review.publishedText(scope, revision, "Checked."));
  assert.equal(fetch.mock.callCount(), 1);
});

test("a failed speculative review stays closed without a second call for the same candidate", async (t) => {
  const fetch = fakeReview(t, async () => new Response(null, { status: 503 }));
  const review = new PreparedFamilyReview(scope, revision, new AbortController().signal);
  review.prepare("An unchecked reply.");
  assert.equal(await review.publishedText(scope, revision, "An unchecked reply."), familyReviewUnavailable);
  assert.equal(fetch.mock.callCount(), 1);
});

test("tool decisions, truncated replies and unfinished JSON cannot open publication", async (t) => {
  const fetch = fakeReview(t, async () => reply("ALLOW"));
  const review = new PreparedFamilyReview(scope, revision, new AbortController().signal);
  const candidate = prepareManagedSay((text) => review.prepare(text));
  candidate('{"kind":"project","title":"Homework"}');
  candidate('{"kind":"say","text":"incomplete"');
  assert.equal(fetch.mock.callCount(), 0);
  const delta = { content: '{"kind":"say","text":"Never verified."}' };
  const event = { choices: [{ delta, finish_reason: "length" }] };
  const response = new Response("data: " + JSON.stringify(event) + "\n\n");
  assert.equal(await readStreamContent(response.body!, candidate), undefined);
  await waitForImmediate();
  review.cancel();
  assert.equal(fetch.mock.callCount(), 1);
});
