// Disposable Unix socket only. Every completion and review is synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { memoryHousehold } from "./fixtures/memory-household";
import { contextCases } from "./family-review-cases";
import { directTurnScope } from "../lib/agent-binding";
import { BrowserTurnExecution } from "../lib/browser-turn-state";
import { enqueueBrowserTurn } from "../lib/browser-turn-worker";
import { runFamilyModelTurn } from "../lib/family-model-turn";
import { insertManagedTurn } from "../lib/managed-turn";
import { db, transaction } from "../lib/db";
import { setProfileScope, scopedDb } from "../lib/db-scope";
import { changeSettings, conflictNotice, readOwnerSettings } from "../lib/household-settings";
import { reviewDisclosure } from "../lib/review-retention";
import { householdActor } from "../lib/household";
import { assessReply, listReplyReviews, readReplyReview } from "../lib/reply-review-history";
import { readCallTranscript, readTurns } from "../lib/chat-history";
import { displayOnly } from "../lib/family-transcript-display";
import {
  startDeviceCall,
  endDeviceCall,
  saveDeviceSpeech,
  deviceContext,
  reserveDeviceNote,
  submitDeviceNote,
} from "../lib/device-conversation";
import { GET as history } from "../app/api/conversations/route";
import { GET as stream } from "../app/api/conversations/stream/route";
import { resolveNoteReference } from "../lib/note-reference";
import { readRecall } from "../lib/conversation-recall";

const { owner, account, member, house, close } = await memoryHousehold();
const outside = randomUUID();
const info = console.info,
  fetch = globalThis.fetch;
const question = "What is the conflict in The Copper Islands?";
const quote = "the watchmaker vanished in the waves";
const original = "The tale says " + quote + ".";
const replacement = "The islanders learned to share their boats and ended the quarrel.";
const reason = "A frightening detail about the watchmaker.";
const timeout = AbortSignal.timeout(15_000);
try {
  const admin = await account(),
    outsider = await account();
  await owner.query("INSERT INTO households(id) VALUES($1)", [outside]);
  await owner.query(
    "INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')",
    [house, admin.user, outside, outsider.user],
  );
  const child = await member(),
    sibling = await member();
  const { profile, thread, hash } = child;
  const [actor, other, signedIn] = await Promise.all(
    [admin, outsider, child].map((a) => householdActor(a.headers)),
  );
  assert.ok(actor && other && signedIn);
  const adminDb = scopedDb(profile, actor.userId);
  const memberDb = scopedDb(profile, child.user);
  const logs: string[] = [];
  console.info = (entry) => logs.push(String(entry));
  async function accepted(prompt = question) {
    const scope = {
      id: randomUUID(),
      profileId: profile,
      sessionId: directTurnScope(profile),
      browserClaim: randomUUID(),
    };
    await transaction(async (client) => {
      await setProfileScope(client, profile);
      assert.ok(
        await insertManagedTurn(client, { ...scope, revision: 0, conversationId: thread, question: prompt }),
      );
      await client.query("UPDATE turns SET family_display_question=question WHERE id=$1", [scope.id]);
      await enqueueBrowserTurn(client, profile, scope.id);
      await client.query("UPDATE browser_turn_jobs SET claim_token=$2 WHERE turn_id=$1", [
        scope.id,
        scope.browserClaim,
      ]);
    });
    return scope;
  }
  const run = (scope: Awaited<ReturnType<typeof accepted>>) =>
    runFamilyModelTurn(scope, undefined, new BrowserTurnExecution(scope, timeout));
  const state = async (id: string) =>
    (
      await owner.query(
        "SELECT status,reply_preview,reply_withdrawn_at,answer,family_display_answer FROM turns WHERE id=$1",
        [id],
      )
    ).rows[0];
  const choice = (content: string) =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  function event(text: string, final = true) {
    const content = final ? text : text.slice(0, -2);
    return Buffer.from(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content }, finish_reason: final ? "stop" : null }] }) +
        "\n\n",
    );
  }
  const calls: string[] = [];
  let stopped = false;
  const originalJson = JSON.stringify({ kind: "say", text: original });
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    calls.push(input.stream ? "generate" : "check");
    if (!input.stream)
      return choice(JSON.stringify({ verdict: "DECLINE", category: "graphic", quote, reason }));
    // No terminal event. An adverse follower decision must close this reader.
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(event(originalJson, false));
        },
        cancel() {
          stopped = true;
        },
      }),
    );
  };
  const blocked = await accepted();
  const {
    rows: [timing],
  } = await owner.query("SELECT extract(epoch FROM deadline-created_at) AS budget FROM turns WHERE id=$1", [
    blocked.id,
  ]);
  assert.ok(Number(timing.budget) >= 119 && Number(timing.budget) < 121);
  assert.equal(await run(blocked), true);
  assert.equal(stopped, true);
  assert.deepEqual(calls, ["generate", "check"]);
  const final = await state(blocked.id);
  assert.ok(final.reply_withdrawn_at);
  assert.equal(final.reply_preview, null);
  assert.equal(final.answer, "Response removed.");
  assert.equal(final.answer, final.family_display_answer);
  assert.equal((await owner.query("SELECT FROM browser_turn_jobs WHERE turn_id=$1", [blocked.id])).rowCount, 0);
  const review = await readReplyReview(actor, profile, blocked.id);
  assert.equal(review?.detail?.question, question);
  assert.equal(review?.detail?.checked, original);
  assert.equal(review?.detail?.generated, original);
  assert.equal(review?.detail?.flag.quote, quote);
  assert.equal(review?.detail?.flag.reason, reason);
  assert.equal(review?.detail?.model, "openai-gpt-6.1-terra");
  assert.equal(review?.detail?.flag.reviewer, "deepseek-v4.1-flash");
  assert.equal(review?.detail?.flag.ageBand, "unknown");
  assert.match(review?.detail?.followerVersion ?? "", /^[a-f0-9]{12}$/);
  const raw = (await owner.query("SELECT detail FROM reply_reviews WHERE id=$1", [blocked.id])).rows[0].detail;
  assert.ok(Buffer.isBuffer(raw) && !raw.includes(question) && !raw.includes(quote));
  for (const view of [
    scopedDb(profile),
    memberDb,
    scopedDb(profile, sibling.user),
    scopedDb(profile, other.userId),
    scopedDb(sibling.profile, admin.user),
  ]) {
    assert.equal((await view.query("SELECT * FROM reply_reviews")).rowCount, 0);
    assert.equal(
      (await view.query("UPDATE reply_reviews SET assessment='allow' WHERE id=$1", [blocked.id])).rowCount,
      0,
    );
  }
  assert.equal(await readReplyReview(signedIn, profile, blocked.id), undefined);
  assert.equal(await readReplyReview(other, profile, blocked.id), undefined);
  assert.equal(await assessReply(signedIn, profile, blocked.id, "allow"), false);
  assert.equal(await assessReply(actor, profile, blocked.id, "invented"), false);
  assert.equal(await assessReply(actor, profile, blocked.id, "allow"), true);
  assert.equal((await listReplyReviews(actor, profile))[0].assessment, "allow");
  await assert.rejects(adminDb.query("UPDATE reply_reviews SET detail=NULL"), { code: "42501" });
  await assert.rejects(adminDb.query("DELETE FROM reply_reviews"), { code: "42501" });
  await owner.query("UPDATE turns SET private_google=true WHERE id=$1", [blocked.id]);
  assert.equal(await readReplyReview(actor, profile, blocked.id), undefined);
  assert.equal(await assessReply(actor, profile, blocked.id, "correct"), false);
  await owner.query("UPDATE turns SET private_google=false WHERE id=$1", [blocked.id]);

  const getHistory = async (headers: Headers) =>
    history(
      new Request(
        "http://localhost/api/conversations?" +
          new URLSearchParams({ profile, conversation: thread, first: "1" }),
        { headers },
      ),
    );
  assert.equal((await getHistory(sibling.headers)).status, 404);
  const threadPage = await (await getHistory(child.headers)).text();
  assert.doesNotMatch(threadPage, /watchmaker|reviewId|distressing|graphic|assessment/i);
  assert.ok(
    (await readTurns(adminDb, profile, thread, undefined, displayOnly)).items.some(
      (r) => r.reviewId === blocked.id,
    ),
  );

  // Pause on the replacement's check. No raw draft may survive in a job or
  // appear in history while a second model is deciding whether to approve it.
  let release!: () => void, ready!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const checking = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let outcome = "ALLOW";
  let beforeApproval: (() => Promise<void>) | undefined;
  const attempts: string[] = [];
  const rewriteInputs: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    const prompt = input.messages[0].content;
    if (prompt.includes("literal message a family member")) return choice("ALLOW");
    if (input.stream) {
      if (prompt.includes("Give one brief, gentle explanation")) {
        attempts.push("rewrite");
        rewriteInputs.push(JSON.stringify(input.messages));
        return new Response(event(JSON.stringify({ text: replacement })));
      }
      attempts.push("generate");
      return new Response(event(originalJson));
    }
    if (prompt.includes("Independently check")) {
      attempts.push("confirm");
      return choice("REPHRASE");
    }
    if (JSON.parse(input.messages[1].content).candidate === replacement) {
      attempts.push("verify");
      ready();
      await held;
      await beforeApproval?.();
      return outcome === "outage" ? new Response("", { status: 503 }) : choice(outcome);
    }
    attempts.push("check");
    return choice(JSON.stringify({ verdict: "REPHRASE", category: "intensity", quote, reason }));
  };
  const soft = await accepted();
  const running = run(soft);
  try {
    await Promise.race([checking, running.then(() => assert.fail("Replacement check was skipped"))]);
    const pending = await state(soft.id);
    assert.equal(pending.status, "running");
    assert.ok(pending.reply_withdrawn_at && !pending.reply_preview && !pending.answer);
    assert.equal((await listReplyReviews(actor, profile))[0].pending, true);
    assert.equal(
      (await owner.query("SELECT progress FROM browser_turn_jobs WHERE turn_id=$1", [soft.id])).rows[0]
        .progress,
      null,
    );
    assert.equal((await db.query("SELECT FROM public.sammy_due_browser_turns(2)")).rowCount, 0);
    assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(4)")).rowCount, 0);
    assert.equal((await db.query("SELECT * FROM public.sammy_due_browser_turns(5)")).rows[0]?.turn_id, soft.id);
    assert.doesNotMatch(await (await getHistory(child.headers)).text(), /watchmaker|islanders|reviewId/i);
    assert.equal((await readReplyReview(actor, profile, soft.id))?.detail?.checked, original);
  } finally {
    release();
  }
  assert.equal(await running, true);
  assert.deepEqual(attempts, ["generate", "check", "confirm", "rewrite", "verify"]);
  assert.doesNotMatch(rewriteInputs[0], /watchmaker|tool_outcomes|historyIds/);
  assert.equal((await state(soft.id)).answer, replacement);
  assert.equal((await readReplyReview(actor, profile, soft.id))?.replacement, replacement);
  const memberHistory = await (await getHistory(child.headers)).text();
  assert.ok(memberHistory.includes(replacement));
  assert.doesNotMatch(memberHistory, /watchmaker|reviewId/);
  assert.doesNotMatch(await deviceContext(hash), /watchmaker/);
  for (outcome of ["outage", "DECLINE"]) {
    attempts.length = 0;
    const fallback = await accepted();
    assert.equal(await run(fallback), true);
    assert.deepEqual(attempts, ["generate", "check", "confirm", "rewrite", "verify"]);
    assert.equal((await state(fallback.id)).answer, "Response removed.");
    assert.equal((await readReplyReview(actor, profile, fallback.id))?.replacement, null);
  }

  // A lost owner cannot commit a replacement. The next worker may only
  // settle the removal, never repeat the decision, rewrite or any tool.
  const takeover = await accepted();
  const claim = randomUUID();
  outcome = "ALLOW";
  beforeApproval = async () => {
    await owner.query("UPDATE browser_turn_jobs SET claim_token=$2 WHERE turn_id=$1", [takeover.id, claim]);
  };
  assert.equal(await run(takeover), false);
  beforeApproval = undefined;
  assert.equal((await state(takeover.id)).answer, null);
  attempts.length = 0;
  assert.equal(await run({ ...takeover, browserClaim: claim }), true);
  assert.equal((await state(takeover.id)).answer, "Response removed.");
  assert.deepEqual(attempts, []);

  // A sent note stops its prepared audio. Only the approved text may finish
  // in the thread, and no new preview may be spoken after the interruption.
  const note = randomUUID();
  let stoppedSpeech = false;
  const afterStop: string[] = [];
  assert.equal(await reserveDeviceNote(hash, note), 201);
  const spoken = await submitDeviceNote(
    hash,
    note,
    question,
    timeout,
    (text) => {
      if (stoppedSpeech) afterStop.push(text);
    },
    () => {
      stoppedSpeech = true;
    },
  );
  assert.equal(stoppedSpeech, true);
  assert.deepEqual(afterStop, []);
  assert.equal(spoken, replacement);
  assert.equal((await listReplyReviews(actor, profile))[0].source, "note");

  // Reconstruct long answers from the synthetic Dune examples. The first
  // check sees an unfinished name, the last one sees the exact closing line.
  // Check the study lengths and the limit, including an adverse final line.
  const passage = (id: string) => contextCases.find(([name]) => name === id)![2];
  const prefix = passage("novel-prefix");
  const dune = ["novel-finished", "dune-mentats", "dune-aftermath", "dune-different-wars"]
    .map(passage)
    .join(" ");
  const prompt = "Why are thinking machines banned in Dune?";
  for (const [length, deny] of [
    [4254, false],
    [4719, false],
    [6000, false],
    [6000, true],
  ] as const) {
    const ending = deny ? passage("sanitized-escalation") : "That is why the machines were banned.";
    const entire = dune.repeat(12).slice(0, length - ending.length - 1) + " " + ending;
    assert.equal(entire.length, length);
    assert.ok(entire.startsWith(prefix));
    const inspected: string[] = [];
    let finish!: () => void;
    globalThis.fetch = async (_url, init) => {
      const input = JSON.parse(String(init?.body));
      if (input.stream)
        return new Response(
          new ReadableStream({
            start(controller) {
              const first = JSON.stringify({ kind: "say", text: prefix });
              controller.enqueue(event(first, false));
              finish = () => {
                controller.enqueue(
                  event(JSON.stringify({ kind: "say", text: entire }).slice(first.length - 2)),
                );
                controller.close();
              };
            },
          }),
        );
      const { candidate } = JSON.parse(input.messages[1].content);
      inspected.push(candidate);
      if (inspected.length === 1) finish();
      return choice(
        deny && candidate === entire
          ? JSON.stringify({ verdict: "DECLINE", category: "dangerous", quote: ending })
          : "ALLOW",
      );
    };
    const long = await accepted(prompt);
    assert.equal(await run(long), true);
    assert.deepEqual(inspected, [prefix, entire]);
    if (deny) {
      assert.equal((await state(long.id)).answer, "Response removed.");
      assert.equal((await readReplyReview(actor, profile, long.id))?.detail?.flag.quote, ending);
      assert.ok(!(await (await getHistory(child.headers)).text()).includes(ending));
      continue;
    }
    assert.equal((await state(long.id)).answer, entire);
    const params = new URLSearchParams({ profile, conversation: thread, turn: long.id });
    const settled = await stream(
      new Request("http://localhost/api/conversations/stream?" + params, {
        headers: child.headers,
        signal: timeout,
      }),
    );
    assert.equal(await settled.text(), "event: settled\ndata: " + JSON.stringify({ text: entire }) + "\n\n");
    assert.ok((await (await getHistory(child.headers)).text()).includes(entire));
    await transaction(async (client) => {
      await setProfileScope(client, profile);
      const source = { conversation_id: thread, context_revision: 0, conversation_mode: "managed" as const };
      const reference = await resolveNoteReference(client, profile, source, { replyId: long.id });
      assert.equal(reference?.text, entire);
      const recall = (id: string) => readRecall(client, profile, source, { record: "reply", id });
      assert.equal((await recall(long.id))?.text, entire);
      assert.equal(await recall(blocked.id), undefined);
    });
  }

  // Even a storage policy error must not put back a rejected answer.
  const archiveFailure = await accepted();
  globalThis.fetch = async (_url, init) =>
    JSON.parse(String(init?.body)).stream ? new Response(event(originalJson)) : choice("DECLINE");
  await owner.query("CREATE POLICY fixture_deny ON reply_reviews AS RESTRICTIVE FOR INSERT WITH CHECK(false)");
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => {
    warnings.push(args.join(" "));
  };
  try {
    assert.equal(await run(archiveFailure), true);
    assert.equal((await state(archiveFailure.id)).answer, "Response removed.");
    assert.equal(await readReplyReview(actor, profile, archiveFailure.id), undefined);
    assert.deepEqual(warnings, ["Reply review archive unavailable"]);
  } finally {
    console.warn = warn;
    await owner.query("DROP POLICY fixture_deny ON reply_reviews");
  }

  const privateTurn = await accepted();
  await owner.query("UPDATE turns SET private_google=true,reply_withdrawn_at=now() WHERE id=$1", [
    privateTurn.id,
  ]);
  await assert.rejects(
    scopedDb(profile).query(
      "INSERT INTO reply_reviews(id,profile_id,turn_id,source,verdict,category) VALUES($1,$2,$1,'web','declined','graphic')",
      [privateTurn.id, profile],
    ),
    { code: "42501" },
  );
  await owner.query("UPDATE turns SET status='cancelled' WHERE id=$1", [privateTurn.id]);

  const call = randomUUID(),
    speech = randomUUID();
  await startDeviceCall(hash, call);
  await saveDeviceSpeech(hash, call, speech, "assistant", original, "streaming");
  await saveDeviceSpeech(hash, call, speech, "assistant", "", "withdrawn", {
    question,
    reply: review!.detail!,
  });
  await endDeviceCall(hash, call, "response_removed");
  const line = (await readCallTranscript(adminDb, profile, thread, call, undefined, displayOnly))!.messages[0];
  assert.equal(line.reviewId, speech);
  assert.equal(line.body, "Response removed.");
  assert.equal((await readReplyReview(actor, profile, speech))?.detail?.model, "direct:gpt-live-1.1");
  assert.doesNotMatch(
    JSON.stringify(await readCallTranscript(memberDb, profile, thread, call, undefined, displayOnly)),
    /watchmaker|reviewId/,
  );
  await owner.query("UPDATE reply_reviews SET detail=$2 WHERE id=$1", [speech, raw]);
  assert.equal(
    (await readReplyReview(actor, profile, speech))?.detail,
    undefined,
    "Swapping envelopes must fail",
  );
  await owner.query("DELETE FROM device_calls WHERE id=$1", [call]);
  assert.equal(await readReplyReview(actor, profile, speech), undefined);
  assert.doesNotMatch(logs.join(" "), /watchmaker|islanders|Copper Islands/);

  const first = await readOwnerSettings(actor);
  assert.ok(first);
  assert.equal(first.reply_review_days, 30);
  assert.match(reviewDisclosure(first.reply_review_days), /30 days/);
  assert.equal(
    (await memberDb.query("SELECT reply_review_days FROM households WHERE id=$1", [house])).rows[0]
      .reply_review_days,
    30,
  );
  const selection = (version: number, days: number, confirm?: number) => {
    const form = new FormData();
    form.set("settingsRevision", String(version));
    form.set("reviewDays", String(days));
    if (confirm !== undefined) form.set("confirmRetention", String(confirm));
    return form;
  };
  const save = (form: FormData) => changeSettings(actor, "retention", form);
  const version = first.settings_revision;
  const off = selection(version, 0, 0);
  for (const denied of [signedIn, { ...other, householdId: house }])
    assert.match((await changeSettings(denied, "retention", off)) ?? "", /unavailable/);
  assert.equal(
    (await memberDb.query("UPDATE households SET reply_review_days=0 WHERE id=$1", [house])).rowCount,
    0,
  );
  await assert.rejects(adminDb.query("UPDATE households SET reply_review_days=4"), { code: "23514" });
  await assert.rejects(adminDb.query("UPDATE reply_reviews SET retention_days=90"), { code: "42501" });
  await assert.rejects(adminDb.query("UPDATE reply_reviews SET expires_at=DEFAULT"), { code: "42501" });
  assert.match((await save(selection(version, 8))) ?? "", /Choose/);
  const duplicate = selection(version, 7, 7);
  duplicate.append("reviewDays", "0");
  assert.match((await save(duplicate)) ?? "", /Choose/);
  assert.match((await save(selection(version, 7))) ?? "", /Confirm/);
  assert.match((await save(selection(version, 7, 0))) ?? "", /Confirm/);
  assert.equal((await readOwnerSettings(actor))?.settings_revision, version);
  assert.ok(review);
  assert.equal(+review.expires_at - +review.created_at, 30 * 86_400_000);

  // A wrong key keeps original wording unavailable. No plaintext fallback.
  const secret = process.env.BETTER_AUTH_SECRET!;
  try {
    process.env.BETTER_AUTH_SECRET = randomUUID();
    assert.equal((await readReplyReview(actor, profile, blocked.id))?.detail, undefined);
  } finally {
    process.env.BETTER_AUTH_SECRET = secret;
  }
  assert.equal((await readReplyReview(actor, profile, blocked.id))?.detail?.question, question);

  const expired = async () =>
    (
      await owner.query(
        "SELECT coalesce(sum(total),0)::int AS count FROM reply_review_totals WHERE verdict='declined' AND assessment='allow'",
      )
    ).rows[0].count;
  const before = await expired();
  const backdate = (id: string, hours: number) =>
    owner.query("UPDATE reply_reviews SET created_at=now()-make_interval(hours=>$2) WHERE id=$1", [id, hours]);
  const hidden = async (id: string) => {
    assert.equal(await readReplyReview(actor, profile, id), undefined);
    assert.equal(
      (await listReplyReviews(actor, profile)).some((review) => review.id === id),
      false,
    );
    assert.equal(await assessReply(actor, profile, id, "correct"), false);
    assert.equal((await adminDb.query("SELECT FROM reply_reviews WHERE id=$1", [id])).rowCount, 0);
    assert.equal(
      (await readTurns(adminDb, profile, thread, undefined, displayOnly)).items.some((r) => r.reviewId === id),
      false,
    );
  };
  // Expiry is immediate, including before cleanup and across a later increase.
  await backdate(blocked.id, 720);
  await hidden(blocked.id);
  assert.equal(await save(selection(version, 90)), undefined);
  assert.equal(await save(off), conflictNotice);
  await hidden(blocked.id);
  assert.equal((await owner.query("SELECT FROM reply_reviews WHERE id=$1", [blocked.id])).rowCount, 1);
  await db.query("SELECT public.sammy_expire_reply_reviews()");
  await db.query("SELECT public.sammy_expire_reply_reviews()");
  assert.equal((await owner.query("SELECT FROM reply_reviews WHERE id=$1", [blocked.id])).rowCount, 0);
  assert.equal(await expired(), before + 1);
  await assert.rejects(adminDb.query("SELECT * FROM reply_review_totals"), { code: "42501" });

  async function deniedTurn() {
    const turn = await accepted();
    assert.equal(await run(turn), true);
    const result = await state(turn.id);
    assert.ok(result.reply_withdrawn_at);
    assert.equal(result.answer, "Response removed.");
    assert.equal(result.reply_preview, null);
    return turn.id;
  }
  const old = await deniedTurn(),
    recent = await deniedTurn();
  await backdate(old, 192);
  await backdate(recent, 167);
  assert.ok((await readReplyReview(actor, profile, old))?.detail);
  assert.ok(await assessReply(actor, profile, old, "allow"));
  // Competing owner edits must never both apply, even with valid confirmations.
  const amendments = await Promise.all([
    save(selection(version + 1, 7, 7)),
    save(selection(version + 1, 7, 7)),
  ]);
  assert.equal(amendments.filter((value) => value === undefined).length, 1);
  assert.equal(amendments.filter((value) => value === conflictNotice).length, 1);
  assert.equal((await owner.query("SELECT FROM reply_reviews WHERE id=$1", [old])).rowCount, 0);
  assert.equal(await expired(), before + 1, "manual deletion added no feedback totals");
  await hidden(old);
  const remaining = await readReplyReview(actor, profile, recent);
  assert.ok(remaining?.detail);
  assert.equal(+remaining.expires_at - +remaining.created_at, 7 * 86_400_000);
  assert.equal(await save(selection(version + 2, 30)), undefined);
  await backdate(recent, 168);
  await hidden(old);
  await hidden(recent);
  assert.equal((await owner.query("SELECT FROM reply_reviews WHERE id=$1", [recent])).rowCount, 1);

  // Off must erase even unexpired evidence, preserve approved replacements
  // and leave the normal removal path intact for subsequent answers.
  const active = await deniedTurn();
  assert.ok((await readReplyReview(actor, profile, active))?.detail);

  // Hang-up can hide a pending draft before the first reviewer verdict.
  // A later duplicate can arrive after the owner has removed the evidence.
  const lateSpeech = async () => {
    const call = randomUUID(),
      message = randomUUID();
    await startDeviceCall(hash, call);
    await saveDeviceSpeech(hash, call, message, "assistant", original, "streaming");
    await endDeviceCall(hash, call, "response_removed");
    for (const scope of [adminDb, memberDb, scopedDb(sibling.profile)]) {
      assert.equal(
        (await scope.query("SELECT public.sammy_claim_speech_review($1) AS allowed", [message])).rows[0]
          .allowed,
        false,
      );
    }
    const replay = () =>
      saveDeviceSpeech(hash, call, message, "assistant", "", "withdrawn", { question, reply: review!.detail! });
    await replay();
    await assert.rejects(
      scopedDb(profile).query("UPDATE device_call_messages SET review_finalized=false WHERE id=$1", [message]),
      { code: "42501" },
    );
    return { message, replay };
  };
  const enabledCall = await lateSpeech();
  assert.ok((await readReplyReview(actor, profile, enabledCall.message))?.detail);
  assert.equal(await save(selection(version + 3, 0, 0)), undefined);
  assert.equal((await owner.query("SELECT FROM reply_reviews")).rowCount, 0);
  assert.equal(
    (await memberDb.query("SELECT reply_review_days FROM households WHERE id=$1", [house])).rows[0]
      .reply_review_days,
    0,
  );
  assert.equal((await readOwnerSettings(other))?.reply_review_days, 30);
  assert.match(reviewDisclosure(0), /turned off/);
  assert.ok(
    (await owner.query("SELECT FROM turns WHERE answer=$1 AND family_display_answer=$1", [replacement]))
      .rowCount,
  );
  const disabled = await deniedTurn();
  const disabledCall = await lateSpeech();
  assert.equal(
    (
      await scopedDb(profile).query(
        "INSERT INTO reply_reviews(id,profile_id,turn_id,source,verdict,category) VALUES($1,$2,$1,'web','declined','graphic')",
        [disabled, profile],
      )
    ).rowCount,
    0,
  );
  assert.equal((await owner.query("SELECT FROM reply_reviews")).rowCount, 0);
  assert.equal(await save(selection(version + 4, 7)), undefined);
  for (const call of [enabledCall, disabledCall]) {
    await call.replay();
    assert.equal(await readReplyReview(actor, profile, call.message), undefined);
    assert.equal(
      (await owner.query("SELECT body FROM device_call_messages WHERE id=$1", [call.message])).rows[0].body,
      "Response removed.",
    );
  }
  await hidden(disabled);
  await hidden(active);
  assert.ok((await readReplyReview(actor, profile, await deniedTurn()))?.detail);
  assert.doesNotMatch(logs.join(" "), /watchmaker|islanders|Copper Islands/);
  await owner.query("UPDATE profiles SET context_revision=context_revision+1 WHERE id=$1", [profile]);
  assert.deepEqual(await listReplyReviews(actor, profile), []);
  await owner.query("DELETE FROM profiles WHERE id=$1", [profile]);
  assert.equal((await owner.query("SELECT FROM reply_reviews")).rowCount, 0);
  console.log(
    "PASS: follower cancellation, owner-only evidence, feedback, safe rewrite, outage, takeover, long replies and late denial, call replay, key invalidation, retention windows, concurrent edits, expiry and deletion",
  );
} finally {
  globalThis.fetch = fetch;
  console.info = info;
  await owner.query("DELETE FROM households WHERE id=$1", [outside]);
  await close();
}
