import { fictionalProjectSettings } from "./fixtures/services";
// Use the disposable socket database in docs/development/testing.md.
// Send and project commits run as the restricted login. Read back after COMMIT.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { directTurnScope } from "../lib/agent-binding";
import { transaction } from "../lib/db";
import { familyContext, liveTurn } from "../lib/family-context";
import { retryCandidate, retryFailedProject, startProject } from "../lib/project-threads";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { readThread, readTurns } from "../lib/chat-history";
import { readProjectInputs, inputPath, readReviewTables } from "../lib/project-inputs";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { originalFileLimit, workspaceLimit } from "../lib/workspace-files";
import { memoryHousehold } from "./fixtures/memory-household";

const lab = await memoryHousehold();
fictionalProjectSettings();
const { owner, house } = lab;
const { profile, user, thread } = await lab.member(false);
type Ref = import("../lib/asset-reference").AssetRef;
type Input = { name: string; content: Buffer };
type Source = Input & { id: string; position: number };
type Job = {
  id: string;
  conversation_id: string;
  asset_ref: Ref | null;
  asset_root: Ref | null;
  requested_output: string | null;
  project_retry_of: string | null;
  project_input_turn_id: string | null;
};
const file = (label: string) => ({ name: label + ".csv", content: Buffer.from("column\n" + label) });
const ref = (source: Source) => "file:" + source.id;

function message(files: Input[], selection?: string, conversation = thread) {
  const id = randomUUID();
  const form = new FormData();
  form.set("turn", id);
  form.set("question", conversation === thread ? "Compare the columns." : "Try again.");
  form.set("conversation", conversation);
  if (selection) form.set("assetRef", selection);
  for (const f of files) form.append("files", new File([new Uint8Array(f.content)], f.name));
  return {
    id,
    profileId: profile,
    sessionId: directTurnScope(profile),
    form,
    submit: () => sendBrowserTurn(form, user, profile, () => {}),
  };
}

// Simulate the primary's signed-in choice after unified admission. The
// request is a normal foreground message up to the atomic tool commit.
async function applyUpdate(request: ReturnType<typeof message>, target: Job) {
  await transaction(async (client) => {
    const turn = await liveTurn(client, request);
    assert.ok(turn);
    assert.equal(turn.project_discussion_for, target.id);
    const { projects } = await familyContext(client, request, turn);
    assert.ok(
      await startProject(
        client,
        request,
        { threadId: target.conversation_id, useFiles: true },
        undefined,
        "Columns",
        undefined,
        undefined,
        { projects },
      ),
    );
  });
}

async function inputs(turn: string) {
  return (
    await owner.query<Source>(
      "SELECT id,name,content,position FROM chat_files WHERE profile_id=$1 AND turn_id=$2 AND NOT output ORDER BY position,id",
      [profile, turn],
    )
  ).rows;
}

function checkInputs(rows: Source[], expected: Input[]) {
  const actual = rows.map(({ name, content, position }) => ({ name, content, position }));
  const wanted = expected.map(({ name, content }, position) => ({ name, content, position }));
  // Separate artwork has its own allowance at position 3, even with four files.
  // The two rows at that position are ordered by their new copy IDs.
  if (wanted.length === 5) {
    const art = wanted.pop()!;
    const index = actual.findIndex((row) => row.name === art.name);
    assert.ok(index >= 0);
    assert.deepEqual(actual.splice(index, 1), [{ ...art, position: 3 }]);
  }
  assert.deepEqual(actual, wanted);
}

async function send(files: Input[] = [], selection?: string, conversation = thread) {
  const request = message(files, selection, conversation);
  const result = await request.submit();
  assert.equal(result.accepted?.id, request.id, result.href);
  const sources = await inputs(request.id);
  checkInputs(sources, files);
  return { ...request, sources };
}

type Request = Awaited<ReturnType<typeof send>>;
const start = (request: Request, command: Record<string, unknown>) =>
  transaction((c) => startProject(c, request, { title: "Columns", ...command }, undefined, "Columns"));

async function checkJob(
  request: Request,
  selected: string | null,
  expected: Input[],
  retryOf: string | null = null,
) {
  const { rows } = await owner.query<Job>(
    `SELECT t.id,t.conversation_id,t.asset_ref,t.asset_root,t.requested_output,t.project_retry_of,p.project_input_turn_id
     FROM turns t JOIN turns p ON p.id=t.origin_turn_id
     JOIN workspace_jobs j ON j.turn_id=t.id AND j.profile_id=t.profile_id
     WHERE t.profile_id=$1 AND p.id=$2`,
    [profile, request.id],
  );
  assert.equal(rows.length, 1);
  const [job] = rows;
  assert.equal(job.asset_ref, selected);
  assert.equal(job.project_retry_of, retryOf);
  if (selected) assert.equal(job.project_input_turn_id, job.id);
  const copies = await inputs(job.id);
  checkInputs(copies, expected);
  return { ...job, copies };
}

async function retry(job: Awaited<ReturnType<typeof checkJob>>, expected: Input[]) {
  await owner.query("UPDATE turns SET status='failed' WHERE id=$1", [job.id]);
  const again = await send([], undefined, job.conversation_id);
  const pin = await transaction((c) => retryCandidate(c, again));
  assert.ok(pin && pin.failed_id === job.id);
  assert.ok(await transaction((c) => retryFailedProject(c, again, pin)));
  assert.equal(await transaction((c) => retryFailedProject(c, again, pin)), false);
  const next = await checkJob(again, job.asset_ref, expected, job.id);
  assert.equal(next.asset_root, job.asset_root);
  assert.equal(next.requested_output, job.requested_output);
  assert.deepEqual(await inputs(job.id), job.copies);
  return next;
}

async function workerBatch(job: Job) {
  return transaction(async (client) => {
    await setProfileScope(client, profile);
    const rows = await readProjectInputs(
      client,
      { id: job.id, profileId: profile, sessionId: directTurnScope(profile) },
      { ...job, context_revision: 0 },
      null,
    );
    return rows.map(({ name, content, source }) => ({ name, content, source }));
  });
}

async function tableEvidence(
  job: Job,
  staged: (Input & { source?: string })[],
  consumed: string[] = [],
  overrides: Partial<{ allow_workspace: boolean; private_google: boolean }> = {},
) {
  return transaction(async (client) => {
    await setProfileScope(client, profile);
    return readReviewTables(
      client,
      { id: job.id, profileId: profile, sessionId: directTurnScope(profile) },
      { ...job, context_revision: 0, allow_workspace: true, private_google: false, ...overrides },
      null,
      staged.map((f) => ({ name: f.name, path: inputPath(f), source: f.source })),
      consumed,
    );
  });
}

async function complete(request: Request) {
  await owner.query(
    "UPDATE turns SET status='complete',answer='OK',family_display_answer='OK',answered_at=now() WHERE id=$1",
    [request.id],
  );
}

async function denied(request: Request, command: Record<string, unknown>) {
  await start(request, command);
  assert.equal((await owner.query("SELECT id FROM turns WHERE origin_turn_id=$1", [request.id])).rowCount, 0);
}

try {
  await owner.query("UPDATE households SET allow_workspace=true,allow_images=true WHERE id=$1", [house]);
  const four = ["A", "B", "C", "D"].map(file);
  for (const useFiles of [false, true]) {
    const request = await send([file("solo")]);
    const selected = ref(request.sources[0]);
    assert.ok(await start(request, { assetRef: selected, useFiles }));
    await retry(await checkJob(request, selected, request.sources), request.sources);
  }

  for (const index of [0, 1, 2, 3]) {
    const request = await send(four);
    const selected = request.sources[index];
    const expected = [selected, ...request.sources.filter((row) => row.id !== selected.id)];
    const command = { assetRef: ref(selected), useFiles: true };
    assert.ok(await start(request, command));
    const job = await checkJob(request, command.assetRef, expected);
    assert.equal((await request.submit()).accepted?.id, request.id);
    assert.equal(await start(request, command), false);
    assert.deepEqual(await checkJob(request, command.assetRef, expected), job);
    assert.deepEqual(await inputs(request.id), request.sources);
    await retry(job, expected);
  }

  // Interleave a different file so dropping the wrong identical twin changes the order.
  for (const index of [0, 2]) {
    const request = await send([file("twin"), file("middle"), file("twin")]);
    const [first, middle, last] = request.sources;
    assert.notEqual(first.id, last.id);
    const selected = ref(request.sources[index]);
    await start(request, { assetRef: selected });
    await checkJob(request, selected, index === 0 ? [first, middle, last] : [last, first, middle]);
  }

  const previous = await send([file("A"), file("old")]);
  await complete(previous);
  const [a, old] = previous.sources;
  const prior = await send([], ref(old));
  await start(prior, { useFiles: true });
  const snapshot = await checkJob(prior, ref(old), [old, a]);

  // A selected original plus four new uploads must fail before admission.
  // The member can remove any file (here, B) and submit the same draft.
  const tooMany = message(four, ref(a));
  const counts = async () =>
    (
      await owner.query(
        `SELECT
    (SELECT count(*) FROM conversations WHERE profile_id=$1) AS threads,
    (SELECT count(*) FROM workspace_jobs WHERE profile_id=$1) AS jobs,
    (SELECT count(*) FROM turns WHERE profile_id=$1) AS turns,
    (SELECT count(*) FROM chat_files WHERE profile_id=$1) AS files`,
        [profile],
      )
    ).rows[0];
  const unchanged = await counts();
  for (let i = 0; i < 2; i++) {
    const refusal = await tooMany.submit();
    assert.equal(refusal.accepted, undefined);
    assert.match(refusal.href, /original-file-limit/);
    assert.deepEqual(await counts(), unchanged);
  }
  const retained = tooMany.form.getAll("files") as File[];
  assert.deepEqual(
    retained.map((f) => f.name),
    four.map((f) => f.name),
  );
  tooMany.form.delete("files");
  for (const [i, item] of retained.entries()) if (i !== 1) tooMany.form.append("files", item);
  assert.equal((await tooMany.submit()).accepted?.id, tooMany.id);
  const fresh = { ...tooMany, sources: await inputs(tooMany.id) };
  await start(fresh, { useFiles: true });
  const selectedBatch = await checkJob(fresh, ref(a), [a, four[0], four[2], four[3]]);
  console.log("Original + 4 refused twice without any writes. Same draft with A, C, D queued once.");

  // Selection can also happen after the model sees the accepted question.
  // Reject the whole operation, without leaving a thread or losing the parent's files.
  const view = scopedDb(profile, user);
  for (const reviseAsset of [false, true]) {
    const later = await send(four);
    const before = await counts();
    assert.ok(await start(later, { assetRef: ref(a), useFiles: true, reviseAsset }));
    assert.deepEqual(await counts(), before);
    const item = (await readTurns(view, profile, thread, undefined, () => {}, [later.id])).items[0];
    assert.ok(item.answer?.includes(originalFileLimit), item.answer ?? "Missing refusal");
    assert.ok(item.needsFileSelection);
    assert.deepEqual(await inputs(later.id), later.sources);
    assert.equal((await later.submit()).accepted?.id, later.id);
    assert.equal(await start(later, { assetRef: ref(a), useFiles: true, reviseAsset }), false);
    assert.deepEqual(await counts(), before);
  }
  console.log(
    "Model-selected ordinary work and revisions refused before any project change. Four originals retained.",
  );

  const steer = message(four, undefined, selectedBatch.conversation_id);
  steer.form.set("projectAttempt", selectedBatch.id);
  assert.equal((await steer.submit()).accepted?.id, steer.id);
  assert.equal((await steer.submit()).accepted?.id, steer.id);
  await applyUpdate(steer, selectedBatch);
  checkInputs(await inputs(steer.id), four);
  assert.deepEqual(await inputs(selectedBatch.id), selectedBatch.copies);

  // A pending foreground reply has one batch even when updated several times.
  const foreground = await send(four.slice(0, 2), ref(a));
  const correction = message(four.slice(2));
  correction.form.set("steersReply", foreground.id);
  const saved = await counts();
  assert.match((await correction.submit()).href, /original-file-limit/);
  assert.deepEqual(await counts(), saved);
  const [third] = correction.form.getAll("files");
  correction.form.set("files", third);
  assert.equal((await correction.submit()).accepted?.id, foreground.id);
  checkInputs(await inputs(foreground.id), four.slice(0, 3));
  await start(foreground, { reviseAsset: true, useFiles: true });
  const asking = await checkJob(foreground, ref(a), [a, ...four.slice(0, 3)]);
  const prompt = "Which column?";
  await owner.query(
    `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
    project_waiting_for_input=true,answered_at=now() WHERE id=$1`,
    [asking.id, prompt],
  );
  const promptThread = await readThread(view, profile, asking.conversation_id, () => {});
  assert.ok(promptThread?.project?.original);
  const answer = message(four, undefined, asking.conversation_id);
  answer.form.set("projectAttempt", asking.id);
  const stillWaiting = await counts();
  assert.match((await answer.submit()).href, /original-file-limit/);
  assert.deepEqual(await counts(), stillWaiting);
  const chosen = (answer.form.getAll("files") as File[]).slice(1);
  answer.form.delete("files");
  for (const item of chosen) answer.form.append("files", item);
  const accepted = await answer.submit();
  assert.equal(accepted.accepted?.id, answer.id);
  assert.deepEqual(await answer.submit(), accepted);
  await applyUpdate(answer, asking);
  const resumed = await checkJob({ ...answer, sources: await inputs(answer.id) }, ref(a), [
    a,
    ...four.slice(1),
  ]);
  const revisionInputs = [
    { name: a.name, content: a.content, source: "selected original" },
    ...four.slice(1).map((f) => ({ ...f, source: "attached now" })),
    ...four.slice(0, 3).map((f) => ({ ...f, source: "earlier attachment" })),
  ];
  assert.deepEqual(await workerBatch(resumed), revisionInputs);
  const retried = await retry(resumed, [a, ...four.slice(1)]);
  assert.deepEqual(await workerBatch(retried), revisionInputs);
  assert.deepEqual(
    await tableEvidence(retried, revisionInputs),
    revisionInputs.map((f) => ({ name: f.name, text: f.content.toString() })),
  );
  assert.equal(await tableEvidence(retried, revisionInputs, [], { private_google: true }), undefined);
  assert.equal(await tableEvidence(retried, revisionInputs, [], { allow_workspace: false }), undefined);
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [asking.id]);
  assert.equal(await tableEvidence(retried, revisionInputs), undefined);
  assert.deepEqual(await workerBatch(retried), revisionInputs.slice(0, 4));
  console.log(
    "Separate four-file instruction, combined foreground edits, pinned continuation, one retry and receipt replays passed.",
  );
  await retry(snapshot, [old, a]);

  // Unrelated project history can still be helper context. An attachment
  // in it cannot stand in for a member-linked review source.
  const ordinary = await send([file("new")]);
  await start(ordinary, {});
  const active = await checkJob(ordinary, null, [file("new")]);
  const firstFiles = await workerBatch(active);
  assert.equal((await tableEvidence(active, firstFiles))?.length, 1);
  const other = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,answered_at)
    VALUES($1,$2,$3,0,'Separate note','complete','Done',now())`,
    [other, profile, active.conversation_id],
  );
  await owner.query(
    "INSERT INTO chat_files(profile_id,turn_id,name,content,position) VALUES($1,$2,'old.csv',$3,0)",
    [profile, other, Buffer.from("old")],
  );
  const mixed = await workerBatch(active);
  assert.equal(mixed.length, 2);
  assert.equal(await tableEvidence(active, mixed), undefined);
  assert.equal(await tableEvidence(active, firstFiles), undefined);
  console.log(
    "Only complete linked tables reached review. Withdrawn inputs, revoked access and unrelated history were excluded.",
  );

  const batchOnly = await send(four);
  await start(batchOnly, {});
  const firstBatch = await checkJob(batchOnly, null, four);
  await owner.query(
    `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
    project_waiting_for_input=true,answered_at=now() WHERE id=$1`,
    [firstBatch.id, prompt],
  );
  const more = ["E", "F", "G", "H"].map(file);
  const nextAnswer = message(more, undefined, firstBatch.conversation_id);
  nextAnswer.form.set("projectAttempt", firstBatch.id);
  assert.ok((await nextAnswer.submit()).accepted);
  await applyUpdate(nextAnswer, firstBatch);
  const secondBatch = await checkJob({ ...nextAnswer, sources: await inputs(nextAnswer.id) }, null, more);
  const expected = [
    ...more.map((f) => ({ ...f, source: "attached now" })),
    ...four.map((f) => ({ ...f, source: "earlier attachment" })),
  ];
  assert.deepEqual(await workerBatch(secondBatch), expected);
  const separate = message(four, undefined, secondBatch.conversation_id);
  separate.form.set("projectAttempt", secondBatch.id);
  assert.ok((await separate.submit()).accepted);
  await applyUpdate(separate, secondBatch);
  checkInputs(await inputs(separate.id), four);
  assert.deepEqual(await workerBatch(secondBatch), expected);
  assert.deepEqual(await workerBatch(await retry(secondBatch, more)), expected);
  console.log(
    "Worker got eight distinct inputs on continuation and retry. Separate instructions did not displace them.",
  );

  // A clarification may lead to another question, including after a retry.
  // Reserve only the current job copies, never their duplicate request rows.
  async function askAgain(job: Job, room: number, extra: Input[]) {
    await owner.query(
      `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
      project_waiting_for_input=true,answered_at=now() WHERE id=$1`,
      [job.id, prompt],
    );
    const thread = await readThread(view, profile, job.conversation_id, () => {});
    assert.equal(thread?.project?.answerRoom, room);
    const draft = message(extra, undefined, job.conversation_id);
    draft.form.set("projectAttempt", job.id);
    if (extra.length === room && room < (job.asset_ref ? 3 : 4)) {
      const before = await counts();
      draft.form.append("files", new File(["nine"], "extra.csv"));
      assert.match((await draft.submit()).href, new RegExp("answer-files-" + room));
      assert.deepEqual(await counts(), before);
      assert.equal(draft.form.getAll("files").length, extra.length + 1);
      draft.form.delete("files");
      for (const f of extra) draft.form.append("files", new File([new Uint8Array(f.content)], f.name));
    }
    const received = await draft.submit();
    assert.equal(received.accepted?.id, draft.id, received.href);
    assert.deepEqual(await draft.submit(), received);
    await applyUpdate(draft, job);
    return checkJob(
      { ...draft, sources: await inputs(draft.id) },
      job.asset_ref,
      job.asset_ref ? [a, ...extra] : extra,
    );
  }
  for (const exact of [true, false]) {
    const initial = await send(four.slice(0, 2), exact ? ref(a) : undefined);
    await start(initial, { reviseAsset: exact });
    const base = await checkJob(
      initial,
      exact ? ref(a) : null,
      exact ? [a, ...four.slice(0, 2)] : four.slice(0, 2),
    );
    const middle = await askAgain(base, exact ? 5 : 6, more.slice(0, 2));
    const last = await askAgain(middle, exact ? 3 : 4, [file("T")]);
    const original = exact ? [{ name: a.name, content: a.content, source: "selected original" }] : [];
    const prior = [file("T"), ...more.slice(0, 2), ...four.slice(0, 2)];
    const priorFiles = prior.map((f) => ({ ...f, source: "earlier attachment" }));
    const replayed = await retry(last, exact ? [a, file("T")] : [file("T")]);
    const noChange = await askAgain(replayed, exact ? 2 : 3, []);
    assert.deepEqual(await workerBatch(noChange), [...original, ...priorFiles]);
    const extra = ["first", "second", "third"].slice(0, exact ? 2 : 3).map(file);
    const full = await askAgain(noChange, extra.length, extra);
    const final = await askAgain(full, 0, []);
    assert.deepEqual(await workerBatch(final), [
      ...original,
      ...extra.map((f) => ({ ...f, source: "earlier attachment" })),
      ...priorFiles,
    ]);
  }
  // An earlier instruction was delivered separately. After the helper asks
  // a question, preserve its files as data, even at the eight-input boundary.
  for (const exact of [true, false]) {
    const initial = await send(four.slice(0, 3), exact ? ref(a) : undefined);
    await start(initial, { reviseAsset: exact });
    const first = exact ? [a, ...four.slice(0, 3)] : four.slice(0, 3);
    const base = await checkJob(initial, exact ? ref(a) : null, first);
    const twins = [file("cloud"), file("snow"), file("snow"), file("rain")];
    const update = message(twins, undefined, base.conversation_id);
    update.form.set("projectAttempt", base.id);
    assert.ok((await update.submit()).accepted);
    await applyUpdate(update, base);
    const staged = [
      ...(await workerBatch(base)),
      ...twins.map((f) => ({ ...f, source: "steering attachment" })),
    ];
    assert.deepEqual(
      await tableEvidence(base, staged, [update.id]),
      staged.map((f) => ({ name: f.name, text: f.content.toString() })),
    );
    assert.equal(await tableEvidence(base, staged, [separate.id]), undefined);
    const before = await retry(base, first);
    assert.equal((await workerBatch(before)).length, first.length);
    const additions = exact ? more.slice(0, 3) : more;
    const resumed = await askAgain(before, 8 - first.length, additions);
    const attachments = twins.map((f) => ({ ...f, source: "earlier instruction attachment" }));
    const after = await retry(resumed, exact ? [a, ...additions] : additions);
    for (const job of [resumed, after]) {
      const batch = await workerBatch(job);
      assert.equal(batch.length, 7 + twins.length);
      assert.deepEqual(batch.slice(7), attachments);
    }
    const last = await askAgain(after, 1, [file("extra")]);
    const batch = await workerBatch(last);
    assert.equal(batch.length, 8 + twins.length);
    assert.deepEqual(batch.slice(8), attachments);
    assert.equal(
      (await owner.query("SELECT steers_turn_id FROM turns WHERE id=$1", [update.id])).rows[0].steers_turn_id,
      base.id,
    );
    await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [update.id]);
    assert.deepEqual(await workerBatch(last), batch.slice(0, 8));
    assert.equal(await tableEvidence(base, staged, [update.id]), undefined);
  }
  console.log(
    "Instruction files survived questions and retries as separate data, without moving their commands.",
  );
  console.log(
    "Repeated questions and retries kept eight inputs in order. A ninth was refused before admission.",
  );

  // A pre-fix child may already hold a duplicate. Retrying preserves that
  // snapshot instead of interpreting identical contents as proof of overlap.
  const historical = await send([], ref(a));
  await start(historical, {});
  const legacy = await checkJob(historical, ref(a), [a]);
  await owner.query(
    `INSERT INTO chat_files(profile_id,turn_id,name,content,position)
    VALUES($1,$2,$3,$4,1)`,
    [profile, legacy.id, a.name, a.content],
  );
  await retry(await checkJob(historical, ref(a), [a, a]), [a, a]);

  // A reviewed version and its source share ancestry, but have separate file IDs.
  const base = await send([file("source"), file("second")]);
  await complete(base);
  const [original, second] = base.sources;
  await owner.query("UPDATE turns SET asset_ref=$2,asset_root=$2 WHERE id=$1", [base.id, ref(original)]);
  const {
    rows: [approved, pending],
  } = await owner.query<Source>(
    `INSERT INTO chat_files(profile_id,turn_id,name,content,position,output,family_preview_approved)
     VALUES($1,$2,'reviewed.csv',$3,2,true,true),($1,$2,'pending.csv',$4,0,true,false)
     RETURNING id,name,content,position`,
    [profile, base.id, file("reviewed").content, file("pending").content],
  );
  const edit = await send([], ref(approved));
  await start(edit, { reviseAsset: true, useFiles: true });
  const revision = await checkJob(edit, ref(approved), [approved, original, second]);
  assert.equal(revision.asset_root, ref(original));
  assert.equal(revision.requested_output, "csv");
  await retry(revision, [approved, original, second]);
  const includeOutput = await send([], ref(second));
  await start(includeOutput, { useFiles: true });
  await checkJob(includeOutput, ref(second), [second, approved, original]);
  await denied(await send(), { assetRef: ref(pending), useFiles: true });
  const stale = await send([], ref(approved));
  await owner.query("UPDATE chat_files SET family_preview_approved=false WHERE id=$1", [approved.id]);
  await denied(stale, { useFiles: true });

  // Only the object-storage read is simulated. Both grants and the artwork ID
  // are checked in the starter against current household and conversation rows.
  const picture = await send();
  await complete(picture);
  await owner.query(
    `INSERT INTO family_items(id,profile_id,kind,title,origin)
    VALUES($1,$2,'image','Garden','generated')`,
    [picture.id, profile],
  );
  Object.assign(process.env, {
    SPACES_REGION: "nyc3",
    SPACES_BUCKET: "fixture",
    SPACES_ACCESS_KEY_ID: "fixture",
    SPACES_SECRET_ACCESS_KEY: "fixture",
  });
  const artwork = { name: "Saved artwork - Garden.webp", content: Buffer.from([1, 2, 255]) };
  mock.method(S3Client.prototype, "send", async (command: GetObjectCommand) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Key, `sammy/${profile}/${picture.id}.webp`);
    return { Body: { transformToWebStream: () => new Response(new Uint8Array(artwork.content)).body } };
  });
  for (const count of [3, 4]) {
    const illustrated = await send(four.slice(0, count));
    const [first, chosen, ...rest] = illustrated.sources;
    await start(illustrated, { assetRef: ref(chosen), artworkId: picture.id });
    const withArt = [chosen, first, ...rest, artwork];
    const original = await checkJob(illustrated, ref(chosen), withArt);
    const repeated = await retry(original, withArt);
    for (const job of [original, repeated]) {
      assert.deepEqual(
        (
          await owner.query(
            `SELECT f.name FROM chat_files f JOIN turns t ON t.id=f.turn_id
        WHERE t.id=$1 AND t.checkpoint_images AND f.requires_images`,
            [job.id],
          )
        ).rows,
        [{ name: artwork.name }],
      );
    }
  }

  const mediaRef = "media:" + picture.id;
  const samePicture = await send([file("labels")], mediaRef);
  // The UUID alone is insufficient across file and media namespaces.
  await owner.query("UPDATE chat_files SET id=$1 WHERE turn_id=$2", [picture.id, samePicture.id]);
  await start(samePicture, { artworkId: picture.id });
  const reused = await checkJob(samePicture, mediaRef, [{ ...artwork, name: "Garden.webp" }, file("labels")]);

  const noArt = await send([file("data")]);
  await owner.query("UPDATE households SET allow_images=false WHERE id=$1", [house]);
  assert.equal(
    (await owner.query("SELECT status FROM turns WHERE id=$1", [reused.id])).rows[0].status,
    "cancelled",
  );
  await denied(noArt, { assetRef: ref(noArt.sources[0]), artworkId: picture.id });
  const noProjects = await send([file("data")]);
  await owner.query("UPDATE households SET allow_workspace=false WHERE id=$1", [house]);
  await denied(noProjects, { assetRef: ref(noProjects.sources[0]) });
  await owner.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
  const sibling = await lab.member(false);
  const foreign = message([], ref(a), sibling.thread);
  const rejected = await sendBrowserTurn(foreign.form, sibling.user, sibling.profile, () => {});
  assert.match(rejected.href, /asset-unavailable/);
  assert.equal(rejected.accepted, undefined);

  for (const invalid of [
    [...four, file("E")],
    [file("A"), { name: "big.txt", content: Buffer.alloc(workspaceLimit) }],
  ]) {
    const request = message(invalid);
    assert.match((await request.submit()).href, /invalid-files/);
    assert.deepEqual(await inputs(request.id), []);
  }
  console.log("Project attachment selection, ordering, access, replay and retry passed.");
} finally {
  mock.restoreAll();
  await lab.close();
}
