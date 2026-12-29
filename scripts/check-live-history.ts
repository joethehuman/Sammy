import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GET as conversations } from "../app/api/conversations/route";
import { readCallTranscript, readHistoryVersions, readTurns, type TurnPage } from "../lib/chat-history";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { transaction } from "../lib/db";
import { endDeviceCall, recordUnspokenAnswer, startDeviceCall } from "../lib/device-conversation";
import { displayOnly, hiddenMemberMessage } from "../lib/family-transcript-display";
import { postProjectResult } from "../lib/project-threads";
import { forecastSourcePrefix, forecastSourceUrl } from "../lib/weather-source";
import { memoryHousehold } from "./fixtures/memory-household";

// This fixture only writes fictional records on a disposable Unix socket.
// All history reads use the restricted runtime role and the actual member.
const { owner, member, close } = await memoryHousehold();
try {
  const { profile, thread, user, binding, hash, headers } = await member();
  const sibling = await member();
  const view = scopedDb(profile, user);
  const history = (before?: string, ids?: string[]) =>
    readTurns(view, profile, thread, before, displayOnly, ids);
  const transcript = (id: string, after?: string) =>
    readCallTranscript(view, profile, thread, id, after, displayOnly);
  const revision = async () => (await readHistoryVersions(view, profile, thread)).transcript;
  const request = (params: Record<string, string>, auth = headers) =>
    conversations(
      new Request(
        "http://localhost/api/conversations?" +
          new URLSearchParams({ profile, conversation: thread, ...params }),
        { headers: auth },
      ),
    );
  async function call() {
    const id = randomUUID();
    await startDeviceCall(hash, id);
    return id;
  }
  async function line(
    callId: string,
    body: string,
    role = "user",
    state = "complete",
    display: string | null = body,
  ) {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO device_call_messages(id,call_id,role,body,state,member_display)
      VALUES($1,$2,$3,$4,$5,$6)`,
      [id, callId, role, body, state, role === "user" ? display : null],
    );
    return id;
  }
  async function turn(
    message: string | null,
    question: string,
    answer = "Backend wording",
    status = "complete",
    note = false,
  ) {
    const id = randomUUID();
    if (message || note)
      await owner.query(
        `INSERT INTO voice_attempts(id,client_turn_id,binding_id,context_revision,state,call_message_id)
      VALUES($1,gen_random_uuid(),$2,0,'dispatched',$3)`,
        [id, binding, message],
      );
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,voice_attempt_id,voice_note,
      question,family_display_question,answer,family_display_answer,status,answered_at,session_id)
      VALUES($1,$2,$3,0,$4,$5,$6,$6,$7,$7,$8,CASE WHEN $8='complete' THEN clock_timestamp() END,'fixture')`,
      [
        id,
        profile,
        thread,
        message || note ? id : null,
        note,
        question,
        status === "complete" ? answer : null,
        status,
      ],
    );
    return id;
  }
  async function complete(id: string, answer: string) {
    await owner.query(
      `UPDATE turns SET status='complete',answered_at=clock_timestamp(),answer=$2,family_display_answer=$2
      WHERE id=$1 AND status='running'`,
      [id, answer],
    );
  }

  const ordinary = await call();
  await line(ordinary, "Hello!");
  await line(ordinary, "Hi there!", "assistant");
  await endDeviceCall(hash, ordinary, "ended");
  const live = await call();
  const initial = await revision();
  const lookup = await line(live, "What lives by the shore?");
  const answer =
    "See [the shore guide](https://example.org/shore). https://example.org/shore " +
    "[local](http://box.local/path) `https://example.org/code`\n\n[unused]: https://example.org/unpublished";
  const backend = await turn(lookup, "Check the shore guide.", answer);
  await owner.query("UPDATE turns SET tool_sources=$2 WHERE id=$1", [
    backend,
    JSON.stringify([
      { title: "Unpublished result", url: "https://example.org/raw", excerpt: "Private excerpt" },
    ]),
  ]);
  await line(live, "Let me check.", "assistant");
  await line(live, "You might see a hermit crab!", "assistant");
  const typed = await turn(null, "What lives by the shore?", "Typed answer");
  const weather = await line(live, "Will it rain?");
  const forecast = await turn(weather, "Will it rain?", "Bring a raincoat.");
  await owner.query("UPDATE turns SET tool_sources=$2 WHERE id=$1", [
    forecast,
    JSON.stringify([
      { title: forecastSourcePrefix + "Private place", url: forecastSourceUrl, excerpt: "Private forecast" },
    ]),
  ]);
  await line(live, "Pack a raincoat.", "assistant");
  const unfinished = await line(live, "Try a drawing.");
  const running = await turn(unfinished, "Try a drawing.", "", "running");
  assert.notEqual(await revision(), initial);
  const active = await history();
  assert.equal(active.callBusy, true);
  assert.ok(active.expires);
  assert.deepEqual(
    active.items.map((row) => row.id),
    [ordinary, live, typed],
  );
  const card = active.items[1].call!;
  assert.equal(card.ended, null);
  assert.deepEqual(card.messages[0].links, [{ url: "https://example.org/shore", label: "the shore guide" }]);
  assert.deepEqual(card.messages[3].links, [{ url: forecastSourceUrl, label: "Open-Meteo · Forecast" }]);
  assert.doesNotMatch(
    JSON.stringify(active),
    /Unpublished|Private|Backend wording|Check the shore|Bring a raincoat/,
  );
  assert.deepEqual(
    (await transcript(ordinary))?.messages.map((row) => row.body),
    ["Hello!", "Hi there!"],
  );

  await endDeviceCall(hash, live, "disconnected");
  assert.equal((await history()).callBusy, true, "Hangup does not release a foreground request");
  await owner.query("UPDATE turns SET status='cancelled' WHERE id=$1", [running]);
  const voice = await turn(null, "What lives by the shore?", "Voice note answer", "complete", true);
  const ended = await history();
  assert.ok(!ended.callBusy);
  assert.deepEqual(
    ended.items.map((row) => row.id),
    [ordinary, live, typed, running, voice],
  );
  assert.equal(ended.items.at(-1)?.voiceNote, true);
  assert.equal(ended.items[2].answer, "Typed answer");
  assert.equal(ended.items[3].question, "Try a drawing.", "Retain reviewed retry text");
  assert.equal(ended.items[3].callOutput, true);
  assert.equal(ended.items[1].call?.reason, "disconnected");
  assert.deepEqual(ended.items[1].call?.messages, []);
  assert.deepEqual((await transcript(live))?.messages, card.messages);
  assert.deepEqual(
    (await history(undefined, [backend, forecast, live])).items.map((row) => row.id),
    [live],
    "Lookups answered during the call stay in the spoken transcript",
  );
  assert.deepEqual((await (await request({ first: "1" })).json()).page, JSON.parse(JSON.stringify(ended)));
  await owner.query(
    "UPDATE turns SET answered_at=(SELECT ended_at FROM device_calls WHERE id=$2) WHERE id=$1",
    [backend, live],
  );
  await owner.query("UPDATE turns SET answered_at=NULL WHERE id=$1", [forecast]);
  assert.deepEqual(
    (await history(undefined, [backend, forecast])).items,
    [],
    "Equal or missing times do not prove a late reply",
  );
  assert.equal((await request({ transcript: live }, sibling.headers)).status, 404);
  assert.equal((await request({ first: "1" }, sibling.headers)).status, 404);
  assert.equal(await transcript(live, (await transcript(ordinary))!.messages[0].id), undefined);
  assert.equal((await readTurns(scopedDb(sibling.profile, sibling.user), profile, thread)).items.length, 0);

  const drawing = await call();
  const picture = await turn(await line(drawing, "Draw a crab."), "Draw a crab.", "", "running");
  await endDeviceCall(hash, drawing, "ended");
  await owner.query("UPDATE turns SET tool_outcomes=$2 WHERE id=$1", [
    picture,
    JSON.stringify([{ tool: "image", artifactId: picture }]),
  ]);
  await complete(picture, "Preparing the picture.");
  const work = await call();
  const printable = await line(work, "Make a printable.");
  const pdf = await turn(printable, "Make a printable.");
  const file = randomUUID();
  await owner.query(
    `INSERT INTO family_items(id,profile_id,kind,title,status) VALUES
    ($1,$2,'image','Beach crab','pending'),($3,$2,'pdf','Tide chart','ready')`,
    [picture, profile, file],
  );
  await owner.query("UPDATE turns SET tool_outcomes=$2 WHERE id=$1", [
    pdf,
    JSON.stringify([{ tool: "pdf", artifactId: file }]),
  ]);
  await recordUnspokenAnswer(hash, work, printable);
  const keep = await line(work, "Keep the list.");
  const note = await turn(keep, "Keep the list.", "Note saved.");
  const saved = randomUUID();
  await owner.query(
    `INSERT INTO family_items(id,profile_id,kind,title,body,note_source_turn_id)
    VALUES($1,$2,'note','Shore checklist','Crabs',$3)`,
    [saved, profile, backend],
  );
  await owner.query("UPDATE turns SET note_item_id=$2 WHERE id=$1", [note, saved]);
  await recordUnspokenAnswer(hash, work, keep);
  const outputs = (await history()).items.filter((row) => row.callOutput && row.status === "complete");
  assert.deepEqual(
    outputs.map((row) => row.id),
    [picture, pdf, note],
  );
  assert.ok(outputs.every((row) => !row.question && !row.answer));
  assert.equal(outputs[0].media[0].status, "pending");
  assert.equal(outputs[1].media[0].id, file);
  assert.equal(outputs[2].notes?.[0].id, saved);
  const pending = await revision();
  await owner.query("UPDATE family_items SET status='ready' WHERE id=$1", [picture]);
  assert.notEqual(await revision(), pending);
  assert.equal((await history(undefined, [picture])).items[0].media[0].status, "ready");
  await owner.query("UPDATE family_items SET status='failed' WHERE id=$1", [file]);
  const failed = (await history(undefined, [pdf])).items[0];
  assert.equal(failed.media[0].status, "failed");
  assert.equal(failed.question, "Make a printable.");
  const action = await turn(await line(work, "Save the guide."), "Save the guide.", "Choose an item to save.");
  await owner.query(`UPDATE turns SET tool_outcomes='[{"tool":"note","outcome":"not saved"}]' WHERE id=$1`, [
    action,
  ]);
  assert.equal((await history(undefined, [action])).items[0].answer, "Choose an item to save.");
  const approval = randomUUID();
  const review = await turn(
    await line(work, "Prepare my document."),
    "Prepare my document.",
    "Ready to review.",
  );
  const reviewLink = "[Review Google request](/account/google?action=" + approval + ")";
  await owner.query(
    `INSERT INTO google_workspace_actions(id,profile_id,conversation_id,turn_id,context_revision,
    member_id,product,connection_id,tool,request_key) VALUES($1,$2,$3,$4,0,$5,'docs','fixture','fixture','fixture')`,
    [approval, profile, thread, review, user],
  );
  await owner.query("UPDATE turns SET family_display_answer=$2 WHERE id=$1", [review, reviewLink]);
  assert.equal((await history(undefined, [review])).items[0].answer, reviewLink);

  const start = await turn(await line(work, "Make a beach game."), "Make a beach game.");
  const project = randomUUID(),
    job = randomUUID();
  await owner.query(
    `INSERT INTO conversations(id,profile_id,project_title,family_display_title)
    VALUES($1,$2,'Shore game','Shore game')`,
    [project, profile],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,origin_turn_id,workspace_turn,
    question,project_brief,project_phase,status,session_id)
    VALUES($1,$2,$3,0,$4,true,'Make a beach game.','Build a beach game.','making_art','running','fixture')`,
    [job, profile, project, start],
  );
  const progress = (await history(undefined, [start])).items[0];
  assert.equal(progress.project?.status, "running");
  assert.equal(progress.progress, "Creating artwork…");
  assert.equal(progress.answer, null);
  const steer = await turn(await line(work, "Add shells."), "Add shells.", "", "running");
  await endDeviceCall(hash, work, "ended");
  await owner.query("UPDATE turns SET steers_turn_id=$2,project_brief='Add shells to the game.' WHERE id=$1", [
    steer,
    job,
  ]);
  await complete(steer, "I added your instruction.");
  assert.deepEqual(
    (await history(undefined, [steer])).items,
    [],
    "An instruction must not duplicate the progress link",
  );
  const projectPage = await readTurns(view, profile, project, undefined, displayOnly);
  assert.deepEqual(
    projectPage.items.map((row) => row.question),
    ["Make a beach game.", "Add shells."],
  );
  await owner.query(
    `UPDATE turns SET status='complete',answer='Ready!',family_display_answer='Ready!',
    answered_at=clock_timestamp(),project_phase=NULL WHERE id=$1`,
    [job],
  );
  await owner.query(
    `INSERT INTO chat_files(profile_id,turn_id,name,family_display_name,output,content,family_preview_approved)
    VALUES($1,$2,'Shore.gbc','Shore.gbc',true,'fixture',true)`,
    [profile, job],
  );
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    await postProjectResult(client, profile, job, "Shore.gbc");
    await postProjectResult(client, profile, job, "Shore.gbc");
  });
  const delivered = (await history()).items;
  assert.equal(delivered.filter((row) => row.project_update).length, 1);
  assert.equal(delivered.at(-1)?.project?.id, project);
  assert.equal(delivered.at(-1)?.files[0].format, "gbc");
  assert.match(delivered.at(-1)?.answer ?? "", /press Play/);
  assert.equal(delivered.flatMap((row) => row.files).length, 1);
  assert.deepEqual(
    delivered.filter((row) => row.project?.id === project).map((row) => row.id),
    [delivered.at(-1)!.id],
  );
  assert.deepEqual(
    (await history(undefined, [start, steer])).items,
    [],
    "Only the posted delivery survives refresh",
  );
  const followUp = await call();
  const change = await turn(await line(followUp, "Add a level."), "Add a level.");
  const revisionJob = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,origin_turn_id,workspace_turn,
    question,status,session_id) VALUES($1,$2,$3,0,$4,true,'Add a level.','running','fixture')`,
    [revisionJob, profile, project, change],
  );
  await owner.query("UPDATE turns SET status='failed',project_failure='The build stopped.' WHERE id=$1", [
    revisionJob,
  ]);
  const stopped = (await history(undefined, [change])).items[0];
  assert.equal(stopped.project?.status, "failed");
  assert.equal(stopped.progress, "The build stopped.");
  assert.match(stopped.answer ?? "", /try again/);
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    await postProjectResult(client, profile, revisionJob);
  });
  assert.deepEqual(
    (await history(undefined, [change])).items,
    [],
    "A posted failure replaces the provisional notice",
  );
  assert.match((await history()).items.at(-1)?.answer ?? "", /try again/);

  // A stale ID, another binding, an assistant message and a pre-linkage turn
  // are all conservative fallbacks. Matching question text is irrelevant.
  const orphan = await turn(randomUUID(), "No transcript");
  const wrongRole = await turn(card.messages[1].id, "Unrelated device request");
  const wrongBinding = await turn(lookup, "A different device");
  const other = randomUUID();
  await owner.query(
    `INSERT INTO voice_bindings(id,profile_id,conversation_id,token_hash,expires_at)
    VALUES($1,$2,$3,decode(repeat('01',32),'hex'),now()+interval '1 day')`,
    [other, profile, thread],
  );
  await owner.query("UPDATE voice_attempts SET binding_id=$2 WHERE id=$1", [wrongBinding, other]);
  const legacy = await turn(lookup, "What lives by the shore?");
  await owner.query("UPDATE voice_attempts SET call_message_id=NULL WHERE id=$1", [legacy]);
  assert.deepEqual(
    (await history(undefined, [orphan, wrongRole, wrongBinding, legacy])).items.map((row) => row.id),
    [orphan, wrongRole, wrongBinding, legacy],
  );
  await owner.query("UPDATE turns SET reply_withdrawn_at=clock_timestamp() WHERE id=$1", [backend]);
  await owner.query("UPDATE device_call_messages SET state='withdrawn' WHERE id=$1", [card.messages[2].id]);
  await owner.query("UPDATE device_call_messages SET member_display=$2 WHERE id=ANY($1)", [
    [weather, unfinished],
    hiddenMemberMessage,
  ]);
  const filtered = (await transcript(live))!;
  assert.equal(filtered.messages[2].body, "Response removed.");
  assert.equal(filtered.messages[3].body, hiddenMemberMessage);
  assert.doesNotMatch(JSON.stringify(filtered), /example.org|Open-Meteo|hermit crab|rain\?|Try a drawing/);
  assert.equal((await history(undefined, [running])).items[0].question, "");
  const held = await line(followUp, "Hold this question.", "user", "complete", null);
  const heldTurn = await turn(held, "Hold this question.", "https://example.org/held");
  await endDeviceCall(hash, followUp, "ended");
  process.env.SAMMY_SHOW_PENDING_SPOKEN = "false";
  const reviewing = (await transcript(followUp))!;
  assert.ok(reviewing.reviewPending);
  assert.equal(reviewing.messages.at(-1)?.body, "Checking message…");
  assert.doesNotMatch(JSON.stringify(reviewing), /Hold this question|example.org\/held/);
  assert.equal((await history(undefined, [heldTurn])).items.length, 0);
  await owner.query("UPDATE device_call_messages SET member_display=body WHERE id=$1", [held]);
  const afterReview = (await transcript(followUp))!.messages;
  assert.equal(afterReview.find((line) => line.id === held)?.links?.[0].url, "https://example.org/held");
  assert.equal(
    afterReview.at(-1)?.delivery,
    "result",
    "A linked answer with no recorded speech remains accessible",
  );
  await owner.query("DELETE FROM family_items WHERE id=$1", [picture]);
  assert.equal((await history(undefined, [picture])).items.length, 0, "No empty card after deletion");

  const result = "The pool opens at 9 a.m.";
  const open = await call();
  const poolQuestion = "When does the pool open?";
  const asked = await line(open, poolQuestion);
  const unspoken = await turn(asked, poolQuestion, "", "running");
  await line(open, "Are you still there?");
  await line(open, "I'm here!", "assistant");
  await complete(unspoken, result);
  await owner.query(
    `UPDATE turns SET tool_outcomes='[{"tool":"search","outcome":"Found hours."}]' WHERE id=$1`,
    [unspoken],
  );
  const beforeDelivery = await revision();
  const poolPage = () => history(undefined, [open, unspoken]);
  assert.deepEqual(
    (await poolPage()).items.map((row) => row.id),
    [open],
  );
  await assert.rejects(recordUnspokenAnswer(sibling.hash, open, asked));
  await recordUnspokenAnswer(hash, open, lookup); // message from another call
  assert.equal(await revision(), beforeDelivery);
  await recordUnspokenAnswer(hash, open, asked);
  assert.notEqual(await revision(), beforeDelivery);
  const marked = await revision();
  await recordUnspokenAnswer(hash, open, asked);
  assert.equal(await revision(), marked);
  assert.equal(
    (await owner.query("SELECT tool_outcomes->-1->>'tool' AS tool FROM turns WHERE id=$1", [unspoken])).rows[0]
      .tool,
    "search",
  );
  const deliveredPool = (await poolPage()).items;
  assert.deepEqual(
    deliveredPool.map((row) => row.id),
    [open],
  );
  assert.deepEqual(
    deliveredPool[0].call!.messages.map((row) => row.body),
    [poolQuestion, "Are you still there?", "I'm here!", result],
  );
  assert.equal(deliveredPool[0].call!.messages.at(-1)?.id, unspoken);
  await endDeviceCall(hash, open, "ended");
  assert.deepEqual((await transcript(open))?.messages, deliveredPool[0].call!.messages);
  await owner.query("UPDATE turns SET family_display_answer='Reply hidden by family controls.' WHERE id=$1", [
    unspoken,
  ]);
  assert.equal((await transcript(open))?.messages.at(-1)?.body, "Reply hidden by family controls.");
  await owner.query("UPDATE turns SET reply_withdrawn_at=clock_timestamp() WHERE id=$1", [unspoken]);
  assert.deepEqual(
    (await poolPage()).items.map((row) => row.id),
    [open],
  );

  for (const reason of ["ended", "disconnected"]) {
    const pool = await call();
    const question = "When does the pool open?";
    const message = await line(pool, question, "user", reason === "ended" ? "complete" : "interrupted");
    const lookup = await turn(message, question, "", "running");
    await line(pool, "I'll check.", "assistant");
    await endDeviceCall(hash, pool, reason);
    const speech = await transcript(pool);
    assert.deepEqual(
      speech?.messages.map((row) => row.body),
      [question, "I'll check."],
    );
    const waiting = await history(undefined, [pool, lookup]);
    assert.equal(waiting.callBusy, true);
    assert.deepEqual(
      waiting.items.map((row) => row.id),
      [pool],
    );
    await owner.query(
      `UPDATE turns SET tool_outcomes='[{"tool":"search"}]',
      tool_sources='[{"title":"Pool hours","url":"https://example.org/pool"}]' WHERE id=$1`,
      [lookup],
    );
    await complete(lookup, result);
    const lateRevision = await revision();
    await recordUnspokenAnswer(hash, pool, message);
    assert.equal(await revision(), lateRevision, "A genuinely late answer needs no delivery marker");
    const ready = await history(undefined, [pool, lookup]);
    assert.ok(!ready.callBusy);
    assert.deepEqual(
      ready.items.map((row) => row.id),
      [pool],
      reason,
    );
    const updated = (await transcript(pool))!.messages;
    assert.deepEqual(updated.slice(0, -1), speech?.messages);
    assert.equal(updated.at(-1)?.id, lookup);
    assert.equal(updated.at(-1)?.body, result);
    assert.deepEqual(
      (await history()).items.filter((row) => row.id === lookup),
      [],
    );
    if (reason === "disconnected") {
      await owner.query(
        "UPDATE turns SET family_display_answer='Reply hidden by family controls.' WHERE id=$1",
        [lookup],
      );
      assert.equal((await transcript(pool))?.messages.at(-1)?.body, "Reply hidden by family controls.");
      await owner.query("UPDATE turns SET reply_withdrawn_at=clock_timestamp() WHERE id=$1", [lookup]);
      assert.deepEqual((await history(undefined, [lookup])).items, []);
      assert.doesNotMatch(JSON.stringify(await transcript(pool)), /pool opens|Reply hidden/);
    }
  }

  // Place a call exactly on the cursor, with more hidden turns than a page
  // and a saved item on the other side. Check every ID, including a reload.
  const expected = (await history()).items.map((row) => row.id);
  assert.ok(expected.length < 30);
  const boundary = await call();
  expected.push(boundary);
  for (let i = 0; i < 35; i++) {
    const message = await line(boundary, "Question " + i);
    await turn(message, "Question " + i);
    await line(boundary, "Spoken answer " + i, "assistant");
  }
  await endDeviceCall(hash, boundary, "ended");
  for (let i = 0; i < 59; i++) expected.push(await turn(null, "Chat " + i));
  const first = await history();
  const second = await history(first.next!);
  assert.equal(second.items[0].id, boundary);
  assert.equal(second.next, boundary);
  const third = await history(second.next);
  assert.equal(third.next, null);
  assert.deepEqual(
    [first, second].map((page) => page.items.length),
    [30, 30],
  );
  const flatten = (pages: TurnPage[]) => pages.flatMap((page) => page.items);
  const all = flatten([third, second, first]);
  assert.deepEqual(
    all.map((row) => row.id),
    expected,
  );
  assert.equal(
    all.filter((row) => row.answer === result).length,
    0,
    "No duplicate backend bubbles across pages",
  );
  assert.equal(all.flatMap((row) => row.notes ?? []).filter((item) => item.id === saved).length, 1);
  assert.deepEqual(await history(first.next!), second);
  const speech = (await transcript(boundary))!;
  assert.equal(speech.messages.length, 60);
  assert.equal((await transcript(boundary, speech.next!))?.messages.length, 10);
  console.log(
    "Passed Live history, unspoken and late answers, reviewed links, outputs, retries, project delivery, isolation and both cursors.",
  );
} finally {
  await close();
}
