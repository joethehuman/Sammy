import { fictionalProjectSettings } from "./fixtures/services";
// Disposable PostgreSQL only. Substitute the primary and follower responses,
// then inspect the actual browser queue, project children and helper inputs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { stopBrowserWork } from "../lib/stop-work";
import { directTurnScope } from "../lib/agent-binding";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { readThread, readTurns } from "../lib/chat-history";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { familyContext, liveTurn } from "../lib/family-context";
import { recentReplies } from "../lib/note-reference";
import { projectRequestContext, startProject } from "../lib/project-threads";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { memoryHousehold } from "./fixtures/memory-household";

const lab = await memoryHousehold();
fictionalProjectSettings();
const { owner } = lab;
const member = await lab.member(false);
const { profile, thread, user } = member;
const session = directTurnScope(profile);
const scope = (id: string) => ({ id, profileId: profile, sessionId: session });
const sql = async (query: string, ...values: unknown[]) => (await owner.query(query, values)).rows;
const send = (form: FormData) => sendBrowserTurn(form, user, profile, () => {});
const db = scopedDb(profile, user);
const prompt = "Which coastline?";
type Target = { id: string; conversation: string };

async function create(title: string) {
  const request = randomUUID();
  await sql(
    `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
    VALUES ($1,$2,$3,$4,'running',$5,0)`,
    request,
    profile,
    thread,
    "Draw " + title,
    session,
  );
  assert.ok(
    await transaction((client) =>
      startProject(client, scope(request), { title, output: "pdf" }, undefined, title),
    ),
  );
  const [child] = await sql(
    "SELECT id,conversation_id AS conversation FROM turns WHERE origin_turn_id=$1",
    request,
  );
  return child as Target;
}

function form(target: Target, question: string) {
  const data = new FormData();
  data.set("turn", randomUUID());
  data.set("conversation", target.conversation);
  data.set("question", question);
  if (target.id) data.set("projectAttempt", target.id);
  return data;
}

async function waiting(target: Target) {
  await sql(
    `UPDATE turns SET status='complete',project_waiting_for_input=true,answer='Private draft',
    family_display_answer=$2,answered_at=now() WHERE id=$1`,
    target.id,
    prompt,
  );
}

async function progress(target: Target) {
  const data = await readThread(db, profile, target.conversation, () => {});
  assert.ok(data?.project);
  return data.project;
}

async function settled(id: string) {
  const start = performance.now();
  for (;;) {
    assert.ok(performance.now() - start < 10000, "waiting for " + id);
    const [turn] = await sql("SELECT * FROM turns WHERE id=$1", id);
    if (turn.status !== "running") return turn;
    await delay(10);
  }
}

const snapshot = () =>
  sql(
    `SELECT t.*,to_jsonb(job) AS job,
  (SELECT jsonb_agg(f ORDER BY f.position) FROM chat_files f WHERE f.turn_id=t.id) AS files
  FROM turns t LEFT JOIN workspace_jobs job ON job.turn_id=t.id
  WHERE t.profile_id=$1 AND (t.origin_turn_id IS NOT NULL OR t.steers_turn_id IS NOT NULL)
  ORDER BY t.created_at,t.id`,
    profile,
  );

let worker: ReturnType<typeof startBrowserTurnWorker> | undefined;
let proposal: unknown;
let requests = 0;
const inputs: {
  availableTools: string[];
  projects: { id: string; status: string; prompt: string | null }[];
}[] = [];
globalThis.fetch = async (url, init) => {
  ++requests;
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const body = JSON.parse(String(init?.body));
  if (!body.stream)
    return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
  inputs.push(JSON.parse(body.messages[1].content.split("\n")[0]).conversation);
  if (proposal === "outage") throw new DOMException("Offline", "TimeoutError");
  const reply = { choices: [{ delta: { content: JSON.stringify(proposal) }, finish_reason: "stop" }] };
  return new Response("data: " + JSON.stringify(reply) + "\n\ndata: [DONE]\n\n");
};

async function refused(data: FormData, reason = "project-changed") {
  const result = await send(data);
  assert.equal(result.accepted, undefined);
  assert.equal(new URL(result.href, "http://localhost").searchParams.get("notice"), reason);
  assert.equal((await sql("SELECT FROM turns WHERE id=$1", data.get("turn"))).length, 0);
}

try {
  const moon = await create("Moon Map"),
    reef = await create("Reef Map"),
    tide = await create("Tide Map");
  for (const [phase, stage] of [
    ["editing_files", "running"],
    ["Checking the result for delivery.", "review"],
    ["Waiting to get started…", "queued"],
    ["Waiting for a project computer to become available.", "queued"],
    [null, "queued"],
  ]) {
    await sql("UPDATE turns SET project_phase=$2 WHERE id=$1", moon.id, phase);
    const project = await progress(moon);
    assert.equal(project.state, "running");
    assert.equal(project.status.stage, stage);
    const page = await readTurns(db, profile, thread, undefined, () => {});
    const badge = page.items.find((t) => t.project?.id === moon.conversation)?.project;
    assert.equal(
      badge?.label,
      stage === "review" ? "Checking the result" : stage === "queued" ? "Queued" : "Working on it…",
    );
  }
  console.log("Admission stayed pinned while queued, editing and reviewing badges followed the worker.");
  await waiting(tide);
  const before = await snapshot();
  const rows = await sql("SELECT count(*) FROM turns");
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const reading = await progress(i % 2 ? moon : tide);
    samples.push(performance.now() - start);
    assert.equal(reading.state, i % 2 ? "running" : "waiting");
    assert.equal(reading.prompt, i % 2 ? null : prompt);
    assert.equal(reading.status.stage, i % 2 ? "queued" : "waiting");
  }
  assert.deepEqual(await sql("SELECT count(*) FROM turns"), rows);
  const sibling = await lab.member();
  assert.ok(
    !(await readThread(scopedDb(sibling.profile, sibling.user), sibling.profile, moon.conversation, () => {})),
  );
  assert.equal(requests, 0);
  console.log("20 scoped reads, no turns. Median ms", samples.sort((a, b) => a - b)[9].toFixed(2));
  for (const [field, value] of [
    ["steersTurn", moon.id],
    ["projectAction", "ask"],
    ["projectPrompt", "old"],
  ]) {
    const old = form(moon, "Can you see how far along we are?");
    old.set(field, value);
    await refused(old, "project-reload");
  }
  await refused(form({ ...reef, id: moon.id }, "Add a buoy."));
  const invalid = form(moon, "Change the boat.");
  invalid.append("projectAttempt", reef.id);
  await refused(invalid, "invalid-question");
  await sql("UPDATE conversations SET archived=true WHERE id=$1", moon.conversation);
  await refused(form(moon, "Change it."));
  await sql("UPDATE conversations SET archived=false WHERE id=$1", moon.conversation);
  const approval = randomUUID();
  await sql(
    `INSERT INTO google_workspace_actions(id,profile_id,conversation_id,turn_id,context_revision,
    member_id,product,connection_id,tool,request_key,inline_approval)
    VALUES($1,$2,$3,$4,0,$5,'docs','fixture','fixture','fixture',true)`,
    approval,
    profile,
    tide.conversation,
    tide.id,
    user,
  );
  assert.deepEqual(await progress(tide), {
    id: tide.id,
    state: "approval",
    original: false,
    answerRoom: null,
    phase: null,
    prompt: null,
    status: { stage: "unconfirmed", file: null },
  });
  await sql("DELETE FROM google_workspace_actions WHERE id=$1", approval);
  // Exercise exact Google receipts before and after expiry. Neither can be answered as a clarification.
  const google = await create("Cloud Map");
  await waiting(google);
  const receipt = "[Review Google request](/account/google?approval=" + approval + ")";
  await sql(
    "UPDATE turns SET google_member_id=$2,answer=$3,family_display_answer=$3 WHERE id=$1",
    google.id,
    user,
    receipt,
  );
  const discussion = (await send(form(google, "Is it ready for me to approve?"))).accepted!;
  assert.ok(discussion);
  const checkGoogle = async (stage: string) => {
    const data = await progress(google);
    assert.equal(data.state, "approval");
    assert.equal(data.status.stage, stage);
    assert.equal(data.prompt, null);
    const context = await transaction(async (client) => {
      await setProfileScope(client, profile);
      const target = scope(discussion.id);
      const turn = await liveTurn(client, target);
      assert.ok(turn);
      return familyContext(client, target, turn);
    });
    const current = context.projects.find((item) => item.id === google.conversation);
    assert.equal(current?.status, stage);
    assert.equal(current.prompt, null);
    assert.ok(!JSON.stringify(context).includes(approval));
  };
  await checkGoogle("unconfirmed");
  await sql(
    `INSERT INTO google_workspace_accounts(profile_id,member_id,connection_id,subject,email,refresh_credential,scopes,services)
    VALUES($1,$2,'fixture','demo','demo@example.test','fixture','{}','{google-docs}')`,
    profile,
    user,
  );
  await sql(
    `INSERT INTO google_workspace_actions(id,profile_id,conversation_id,turn_id,context_revision,
    member_id,product,connection_id,tool,request_key,inline_approval)
    VALUES($1,$2,$3,$4,0,$5,'google-docs','fixture','fixture','fixture',true)`,
    approval,
    profile,
    google.conversation,
    google.id,
    user,
  );
  await checkGoogle("google_review");
  await sql("UPDATE google_workspace_actions SET draft_reviewed=true WHERE id=$1", approval);
  await checkGoogle("approval");
  await sql("UPDATE google_workspace_actions SET expires_at=now()-interval '1 minute' WHERE id=$1", approval);
  await checkGoogle("approval_expired");
  await sql("UPDATE google_workspace_accounts SET needs_reauth=true WHERE profile_id=$1", profile);
  await checkGoogle("unconfirmed");
  await transaction((client) => startProject(client, scope(discussion.id), { threadId: google.conversation }));
  assert.match((await settled(discussion.id)).answer, /approval card/);
  assert.equal((await sql("SELECT FROM turns WHERE origin_turn_id=$1", discussion.id)).length, 0);
  await sql("DELETE FROM conversations WHERE id=$1", google.conversation);
  await sql("DELETE FROM google_workspace_accounts WHERE profile_id=$1", profile);
  console.log("Google receipt orphan, checking, pending, expired and disconnected all blocked continuation.");
  assert.deepEqual(await snapshot(), before);
  console.log("Legacy clients, wrong thread, archive and inline approval checks passed.");

  const say = { kind: "say", text: "Let’s talk about it." };
  const cases: [string, Target, string, unknown][] = [
    ["P7", moon, "Have you finished? I only want a progress check, no edits.", say],
    ["P9", tide, "What are you waiting for? I'm only checking. Please don't start working again.", say],
    ["T12", tide, "What do you mean by coastline?", say],
    ["T18", moon, "Can you see how far along we are?", say],
    ["ambiguous", reef, "Maybe change that other map? I forget which.", say],
    ["general", moon, "Why do seals have whiskers?", say],
    ["unavailable", tide, "Is there anything you need from me?", "outage"],
  ];
  for (const [name, target, question, decision] of cases) {
    proposal = decision;
    const request = form(target, question);
    const count = inputs.length;
    const receipt = (await send(request)).accepted!;
    assert.equal(receipt.id, request.get("turn"));
    if (!worker) {
      const [job] = await sql("SELECT worker_version FROM browser_turn_jobs WHERE turn_id=$1", receipt.id);
      assert.equal(job.worker_version, 5);
      worker = startBrowserTurnWorker();
    }
    const turn = await settled(receipt.id);
    assert.equal(turn.project_discussion_for, target.id);
    assert.equal(turn.status, decision === "outage" ? "failed" : "complete");
    assert.ok(inputs.length > count);
    for (const input of inputs.slice(count)) {
      assert.ok(input.availableTools.includes("project"));
      const current = input.projects.find((item) => item.id === target.conversation);
      assert.equal(current?.status, target === tide ? "waiting" : "queued");
      assert.equal(current?.prompt, target === tide ? prompt : null);
    }
    const page = await readTurns(db, profile, target.conversation, undefined, () => {});
    const visible = page.items.find((item) => item.id === receipt.id);
    assert.ok(visible?.discussion && !visible.instructionOnly);
    if (decision === say) assert.equal(visible.answer, say.text);
    assert.equal((await send(request)).accepted?.id, receipt.id);
    assert.deepEqual(await snapshot(), before);
    console.log(name, turn.status, "unchanged jobs, deadlines and steering, including replay");
  }
  assert.ok(worker);
  await worker.stop();
  worker = undefined;
  const calls = requests;
  // A saved decision bypasses parsing. Even here the durable operation wins.
  const replay = (await send(form(tide, "Are we still waiting?"))).accepted!;
  await sql(
    "UPDATE browser_turn_jobs SET worker_version=4,progress=$2 WHERE turn_id=$1",
    replay.id,
    JSON.stringify({
      step: 0,
      bootstrapped: true,
      pending: { finishing: false, decision: { kind: "project", title: "Other map", output: "pdf" } },
    }),
  );
  worker = startBrowserTurnWorker();
  const replayStart = performance.now();
  while ((await sql("SELECT status FROM turns WHERE id=$1", replay.id))[0].status === "running") {
    assert.ok(performance.now() - replayStart < 10000);
    await delay(10);
  }
  await worker.stop();
  worker = undefined;
  assert.equal((await sql("SELECT status FROM turns WHERE id=$1", replay.id))[0].status, "failed");
  assert.deepEqual(await snapshot(), before);
  assert.equal(requests, calls);
  console.log("A cached project proposal on a discussion job failed without execution or inference.");
  const busy = form({ id: "", conversation: thread }, "Tell me a story.");
  assert.ok((await send(busy)).accepted);
  await refused(form(moon, "How is it going?"), "turn-busy");
  await refused(form(tide, "North."), "turn-busy");
  await sql("UPDATE turns SET status='cancelled' WHERE id=$1", busy.get("turn"));
  const update = form(moon, "Use an orange flag instead of the blue one.");
  update.append("files", new File(["orange"], "flag.txt"));
  proposal = { kind: "project", threadId: moon.conversation, acknowledgement: "I’ll make the flag orange." };
  worker = startBrowserTurnWorker();
  const accepted = (await send(update)).accepted!;
  assert.equal(accepted.id, update.get("turn"));
  const revised = await settled(accepted.id);
  assert.equal(revised.answer, "I’ll make the flag orange.");
  assert.equal(revised.project_discussion_for, null);
  assert.equal((await send(update)).accepted?.id, accepted.id);
  assert.deepEqual(
    await sql(`SELECT steers_turn_id AS target,name,convert_from(content,'UTF8') AS content
    FROM turns t JOIN chat_files f ON f.turn_id=t.id WHERE steers_turn_id IS NOT NULL`),
    [{ target: moon.id, name: "flag.txt", content: "orange" }],
  );
  const receiptPage = await readTurns(db, profile, moon.conversation, undefined, () => {});
  assert.equal(receiptPage.items.find((row) => row.id === revised.id)?.answer, revised.answer);
  assert.deepEqual(
    (await snapshot()).filter((t) => t.origin_turn_id),
    before,
  );
  await worker.stop();
  worker = undefined;

  // A worker can publish while Sammy decides whether to steer. Never
  // convert a correction into an answer to an unseen question.
  const late = (await send(form(moon, "Add the moon."))).accepted!;
  const context = await transaction(async (client) =>
    familyContext(client, scope(late.id), (await liveTurn(client, scope(late.id)))!),
  );
  await waiting(moon);
  await transaction((client) =>
    startProject(
      client,
      scope(late.id),
      { threadId: moon.conversation },
      undefined,
      undefined,
      undefined,
      undefined,
      { projects: context.projects },
    ),
  );
  const missed = await settled(late.id);
  assert.equal(missed.project_answer_to, null);
  assert.equal(missed.steers_turn_id, null);
  assert.match(missed.answer, /changed/);
  assert.equal((await send(update)).accepted?.id, accepted.id);
  await sql("UPDATE turns SET asset_ref=$2 WHERE id=$1", moon.id, "file:" + randomUUID());
  const missing = form(moon, "Use the dunes.");
  missing.append("files", new File(["sand"], "dunes.txt"));
  const lost = (await send(missing)).accepted!;
  await transaction((client) => startProject(client, scope(lost.id), { threadId: moon.conversation }));
  assert.equal((await settled(lost.id)).project_answer_to, null);
  assert.equal((await progress(moon)).state, "waiting");
  console.log("Stale steering and missing originals kept the question open.");

  const answer = form(tide, "The jagged northern shore, please.");
  answer.append("files", new File(["rocky"], "shore.txt"));
  const begin = performance.now();
  const competing = form(tide, "The bay.");
  competing.append("files", new File(["rocky"], "shore.txt"));
  const results = await Promise.all([send(answer), send(answer), send(competing)]);
  assert.ok(results.some((result) => result.href.includes("turn-busy")));
  const winner = results.find((result) => result.accepted)?.accepted;
  assert.ok(winner);
  assert.equal(new Set(results.map((result) => result.accepted?.id).filter(Boolean)).size, 1);
  proposal = {
    kind: "project",
    threadId: tide.conversation,
    acknowledgement: "Got it. I’ll carry on with that coastline.",
  };
  worker = startBrowserTurnWorker();
  assert.equal((await settled(winner.id)).status, "complete");
  const jobs = await sql(
    `SELECT t.id,t.origin_turn_id,t.requested_output,p.project_answer_to FROM turns t
    JOIN turns p ON p.id=t.origin_turn_id JOIN workspace_jobs j ON j.turn_id=t.id
    WHERE t.conversation_id=$1 AND t.id<>$2`,
    tide.conversation,
    tide.id,
  );
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.project_answer_to, tide.id);
  assert.equal(job.requested_output, "pdf");
  assert.equal(job.origin_turn_id, winner.id);
  assert.deepEqual(await sql("SELECT name FROM chat_files WHERE turn_id=$1", job.id), [{ name: "shore.txt" }]);
  assert.equal((await send(winner.id === answer.get("turn") ? answer : competing)).accepted?.id, winner.id);
  console.log("One continuation after three competing sends, ms", (performance.now() - begin).toFixed(2));
  const helper = await transaction(async (client) => {
    await setProfileScope(client, profile);
    const turn = await liveTurn(client, scope(job.id));
    assert.ok(turn);
    return {
      context: await familyContext(client, scope(job.id), turn),
      request: await projectRequestContext(client, profile, winner.id, true),
    };
  });
  for (const [, target, question] of cases)
    if (target === tide) assert.ok(!JSON.stringify(helper).includes(question));
  await waiting({ id: job.id, conversation: tide.conversation });
  await refused(form(tide, "The cliffs."));
  const latest = { id: job.id, conversation: tide.conversation };
  const main = { id: "", conversation: thread };
  const fromMain = (await send(form(main, "The west side for the Tide Map."))).accepted!;
  const continued = await settled(fromMain.id);
  assert.equal(continued.project_answer_to, latest.id);
  const next = (await progress(tide)).id;
  assert.notEqual(next, latest.id);
  proposal = { kind: "project", operation: "cancel", threadId: tide.conversation };
  const stop = (await send(form(main, "Actually, stop the map."))).accepted!;
  assert.match((await settled(stop.id)).answer, /stopped/);
  assert.equal((await settled(next)).status, "cancelled");
  assert.equal((await progress(reef)).state, "running");

  // A named, otherwise empty thread can be used just for conversation.
  const [{ id: room }] = await sql(
    `INSERT INTO conversations(profile_id,project_title,family_display_title)
    VALUES ($1,'Lagoon','Lagoon') RETURNING id`,
    profile,
  );
  const idea = { id: "", conversation: room };
  const direct = { kind: "say", text: "Coral Cove. What should live there?" };
  proposal = direct;
  const correction = (await send(form(idea, "I meant Coral Cove."))).accepted!;
  assert.equal((await settled(correction.id)).answer, direct.text);
  assert.equal((await sql("SELECT FROM turns WHERE origin_turn_id=$1", correction.id)).length, 0);

  // Exercise even a mistaken project decision. The two texts deliberately
  // differ. Identity comes from the handoff, never the words or timestamps.
  const brief = "Suggest a habitat for a tiny sea slug.";
  const acknowledgement = "I’d put it in a tide pool.";
  proposal = { kind: "project", threadId: room, brief, acknowledgement };
  const question = "Where would a tiny sea slug live?";
  const sendOnce = form(idea, question);
  const handoff = (await send(sendOnce)).accepted!;
  assert.equal((await settled(handoff.id)).status, "complete");
  assert.equal((await send(sendOnce)).accepted?.id, handoff.id);
  const children = await sql("SELECT id,project_brief FROM turns WHERE origin_turn_id=$1", handoff.id);
  assert.equal(children.length, 1);
  const [child] = children;
  const timeline = async () => (await readTurns(db, profile, room, undefined, () => {})).items;
  const pending = await timeline();
  assert.ok(pending.find((t) => t.id === handoff.id)?.instructionOnly);
  assert.equal(pending.find((t) => t.id === handoff.id)?.project?.status, "running");
  assert.ok(pending.find((t) => t.id === child.id)?.duplicateInstruction);
  assert.equal(child.project_brief, brief);
  const workerInput = await transaction(async (client) =>
    familyContext(client, scope(child.id), (await liveTurn(client, scope(child.id)))!),
  );
  assert.ok(!workerInput.history.some((t) => t.replyId === handoff.id));
  assert.ok(workerInput.history.some((t) => t.replyId === correction.id));
  const published = "A tide pool would be a great home.";
  await sql(
    "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=now() WHERE id=$1",
    child.id,
    published,
  );
  const done = (await timeline()).filter((t) => t.id !== correction.id);
  assert.deepEqual(
    done.filter((t) => !t.duplicateInstruction).map((t) => t.question),
    [question],
  );
  assert.deepEqual(
    done.filter((t) => !t.instructionOnly).map((t) => t.answer),
    [published],
  );
  assert.equal((await sql("SELECT answer FROM turns WHERE id=$1", handoff.id))[0].answer, acknowledgement);
  const history = await transaction(async (client) => {
    await setProfileScope(client, profile);
    return recentReplies(client, profile, {
      conversation_id: room,
      context_revision: 0,
      conversation_mode: "managed",
    });
  });
  assert.deepEqual(
    history.map((t) => t.id),
    [correction.id, child.id],
  );
  // The receipt and final answer may be on different pages. A subsequent
  // file request, even with identical wording, still gets its own response.
  const single = await readTurns(db, profile, room, undefined, () => {}, [handoff.id]);
  assert.equal(single.items[0].instructionOnly, true);
  proposal = {
    kind: "project",
    threadId: room,
    brief,
    output: "pdf",
    acknowledgement: "I’ll make a habitat card.",
  };
  const fileRequest = (await send(form(idea, question))).accepted!;
  assert.equal((await settled(fileRequest.id)).status, "complete");
  const fileReceipt = (await timeline()).find((t) => t.id === fileRequest.id);
  assert.equal(fileReceipt?.instructionOnly, false);
  assert.equal(fileReceipt?.answer, "I’ll make a habitat card.");
  console.log("Conversation stayed direct. A same-thread text handoff showed one question and one answer.");
  await worker.stop();
  worker = undefined;
  const cancel = (conversation: string, id: string) =>
    transaction(async (client) => {
      await setProfileScope(client, profile);
      return stopBrowserWork(client, profile, conversation, id);
    });
  assert.equal(await cancel(tide.conversation, reef.id), false);
  assert.equal(await cancel(thread, reef.id), true);
  assert.equal(await cancel(thread, reef.id), false);
  await sql("UPDATE turns SET family_display_answer=NULL WHERE id=$1", moon.id);
  assert.equal((await progress(moon)).state, "unavailable");
  await sql("UPDATE households SET allow_workspace=false WHERE id=$1", lab.house);
  const revoked = form(moon, "Add a raft.");
  revoked.append("files", new File(["denied"], "raft.txt"));
  await refused(revoked, "files-unavailable");
  console.log(
    "Actions, acknowledgements, races, hidden prompts, cancellation, revocation and worker isolation passed.",
  );
} finally {
  await worker?.stop();
  await lab.close();
}
