import { fictionalProjectSettings } from "./fixtures/services";
import { createFixtureAccount } from "./fixtures/account.ts";
// Synthetic member requests and the real two-slot worker, with no network traffic.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { directTurnScope } from "../lib/agent-binding";
import { processMemory } from "../lib/memory-worker";
import { startProject } from "../lib/project-threads";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { createReadiness } from "../server/readiness";
import { recentReplies } from "../lib/note-reference";
import { readThread, readTurns } from "../lib/chat-history";
import { lockProfile } from "../lib/household";
import { stopBrowserWork } from "../lib/stop-work";
import { db, transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { connectionActivity, readHouseholdUsage } from "../lib/household-usage";
import { sendBrowserTurn } from "../lib/send-browser-turn";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1"
)
  throw new Error("Use a disposable Unix-socket database with synthetic auth.");

fictionalProjectSettings();
const owner = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await owner.connect();
process.env.DO_INFERENCE_API_KEY = "fixture";
const house = randomUUID();
const users: string[] = [];
const jobs: string[] = [];
let worker: ReturnType<typeof startBrowserTurnWorker> | undefined;
function form(conversation: string, question: string) {
  const value = new FormData();
  value.set("turn", randomUUID());
  value.set("question", question);
  value.set("conversation", conversation);
  return value;
}

async function account() {
  const { user } = await createFixtureAccount({
    name: "Test member",
    email: randomUUID() + "@example.test",
    password: randomBytes(24).toString("hex"),
  });
  users.push(user.id);
  return user;
}

async function member() {
  const profile = randomUUID();
  await owner.query(
    "INSERT INTO profiles(id,name,household_id,conversation_mode,memory_enabled,allow_auto_memory) VALUES($1,$2,$3,'managed',true,true)",
    [profile, "Test " + profile.slice(0, 8), house],
  );
  const user = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES($1,$2,'member',$3)", [
    house,
    user.id,
    profile,
  ]);
  const chat = (await owner.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]))
    .rows[0].id;
  return {
    profile,
    chat,
    user: user.id,
    send: (request: FormData) => sendBrowserTurn(request, user.id, profile, () => {}),
  };
}

let started = 0,
  active = 0,
  peak = 0;
let released = 0,
  refilled = 0;
const release: (() => void)[] = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const input = JSON.parse(String(init?.body));
  if (!input.stream)
    return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
  peak = Math.max(peak, ++active);
  if (++started === 3) refilled = performance.now();
  if (started <= 2)
    await new Promise<void>((done) => {
      release.push(done);
    });
  active--;
  const content = JSON.stringify({ kind: "say", text: "Here is your answer." });
  return new Response(
    "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n",
  );
};
async function until(check: () => boolean | Promise<boolean>) {
  const until = Date.now() + 10000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("Worker did not settle");
    await delay(5);
  }
}
try {
  await owner.query(
    "INSERT INTO households(id,allow_workspace,allow_images,allow_devices) VALUES($1,true,true,true)",
    [house],
  );
  const [main, second, third] = [await member(), await member(), await member()];
  const { profile, chat } = main;
  const origin = randomUUID(),
    child = randomUUID(),
    project = randomUUID();
  await owner.query(
    `INSERT INTO conversations(id,profile_id,project_title,family_display_title)
    VALUES($1,$2,'Test project','Test project')`,
    [project, profile],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,status,question,context_revision,
    answer,origin_turn_id,workspace_turn,family_display_question,family_display_answer)
    VALUES ($1,$2,$3,$4,'complete','Build',0,'Starting',NULL,false,'Build','Starting'),
           ($5,$2,$6,$4,'running','Build',0,NULL,$1,true,'Build',NULL)`,
    [origin, profile, chat, directTurnScope(profile), child, project],
  );
  const visible = await readTurns(scopedDb(profile, main.user), profile, project);
  assert.equal(visible.items.find((item) => item.id === child)?.canSteer, true);
  assert.equal((await readThread(scopedDb(profile, main.user), profile, project))?.project?.id, child);
  const correction = form(project, "Make it green.");
  correction.set("projectAttempt", child);
  correction.append("files", new File(["Green"], "color.txt"));
  await assert.rejects(
    sendBrowserTurn(correction, second.user, profile, () => {}),
    /Profile unavailable/,
  );
  assert.match((await second.send(correction)).href, /history-unavailable/);
  const accepted = await main.send(correction);
  assert.equal(accepted.accepted?.status, "running");
  assert.deepEqual(await main.send(correction), accepted);
  const scope = { profileId: profile, sessionId: directTurnScope(profile), id: accepted.accepted!.id };
  assert.ok(
    await transaction((client) =>
      startProject(client, scope, { threadId: project }, undefined, "Test project"),
    ),
  );
  assert.equal((await main.send(correction)).accepted?.status, "complete");
  assert.deepEqual(
    (
      await owner.query(
        `SELECT t.id,f.name FROM turns t JOIN chat_files f ON f.turn_id=t.id
    WHERE t.steers_turn_id=$1 AND t.status='complete'`,
        [child],
      )
    ).rows,
    [{ id: correction.get("turn"), name: "color.txt" }],
  );
  await owner.query("UPDATE turns SET status='complete', answer='Done' WHERE id=$1", [child]);
  const late = form(project, "Green, please.");
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,status,question,context_revision,
    origin_turn_id,workspace_turn) VALUES($1,$2,$3,$4,'running','Another attempt',0,$5,true)`,
    [randomUUID(), profile, project, directTurnScope(profile), accepted.accepted!.id],
  );
  late.set("projectAttempt", child);
  assert.match((await main.send(late)).href, /project-changed/);
  assert.equal((await owner.query("SELECT FROM turns WHERE id=$1", [late.get("turn")])).rowCount, 0);
  const request = form(chat, "How blue is the sea?");
  const first = await main.send(request);
  assert.deepEqual(first.accepted, {
    id: request.get("turn"),
    conversation: chat,
    status: "running",
    workspace: false,
  });
  assert.match((await main.send(form(chat, "Another?"))).href, /turn-busy/);
  jobs.push(first.accepted!.id);
  const admin = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.id,
  ]);
  await scopedDb(profile, admin.id).query(
    `UPDATE profiles SET quiet_start=t-interval '1 hour', quiet_end=t+interval '1 hour'
    FROM (SELECT (now() AT TIME ZONE time_zone)::time AS t FROM households WHERE id=$2) h WHERE id=$1`,
    [profile, house],
  );
  assert.deepEqual(await main.send(request), first);
  assert.match((await main.send(form(chat, "Tomorrow?"))).href, /quiet-hours/);
  for (const other of [second, third]) {
    const reply = await other.send(form(other.chat, "Tell me about the sea."));
    jobs.push(reply.accepted!.id);
  }
  assert.equal((await owner.query("SELECT FROM browser_turn_jobs WHERE turn_id=ANY($1)", [jobs])).rowCount, 3);
  worker = startBrowserTurnWorker();
  await until(() => started === 2);
  released = performance.now();
  release[0]();
  await until(() => started === 3);
  release[1]();
  await until(
    async () => !(await owner.query("SELECT FROM browser_turn_jobs WHERE turn_id=ANY($1)", [jobs])).rowCount,
  );
  assert.equal(started, 3);
  assert.equal(peak, 2);
  assert.equal(
    (
      await owner.query(
        `SELECT FROM turns WHERE id=ANY($1) AND status='complete'
    AND family_display_answer='Here is your answer.'`,
        [jobs],
      )
    ).rowCount,
    3,
  );
  assert.equal((await main.send(request)).accepted?.status, "complete");
  console.log(
    "Passed send, replay, steering, bedtime, profile isolation and worker refill. Time from release of a blocked model to third start (ms)",
    Math.round(refilled - released),
  );
  // Run the transcript callback as in a normal committed submission. Only
  // advance the fixture clock after publication, without seeding any verdict.
  await owner.query("UPDATE turns SET memory_done=true WHERE profile_id=ANY($1)", [
    [main.profile, second.profile, third.profile],
  ]);
  await owner.query("UPDATE profiles SET automatic_memory_after=now()-interval '1 day' WHERE id=$1", [
    second.profile,
  ]);
  const memberDb = scopedDb(second.profile, second.user);
  async function published(question: string) {
    const message = form(second.chat, question);
    const pending: Promise<unknown>[] = [];
    const sent = await sendBrowserTurn(message, second.user, second.profile, (cb) => {
      if (typeof cb === "function") pending.push(Promise.resolve(cb()));
    });
    assert.ok(sent.accepted);
    await Promise.all(pending);
    const id = sent.accepted.id;
    await until(
      async () =>
        !!(
          await memberDb.query(
            `SELECT FROM turns WHERE id=$1 AND status='complete'
      AND family_display_answer='Here is your answer.' AND family_display_question=question`,
            [id],
          )
        ).rowCount,
    );
    return id;
  }
  const seed = await published("I made a drawing of my cat Ivy.");
  await owner.query("UPDATE turns SET created_at=now()-interval '1 minute' WHERE id=$1", [seed]);
  let done!: () => void;
  const held = new Promise<void>((resolve) => {
    done = resolve;
  });
  release.push(() => done());
  let reviewing = false;
  let reviews = 0;
  const work = () =>
    processMemory(AbortSignal.timeout(30000), {
      extractMemory: async (_profile, _model, input) => ({
        changes: [
          {
            operation: "add",
            text: "My cat is Ivy.",
            topic: "people",
            terms: "pet",
            evidence: [{ message: 1 + input.messages.findIndex((m) => m.id === seed), quote: "my cat Ivy" }],
          },
        ],
      }),
      reviewMemory: async (_profile, _model, _input, changes) => {
        reviews++;
        reviewing = true;
        await held;
        return changes;
      },
    });
  const memory = work();
  await until(() => reviewing);
  for (const question of ["How big is the moon?", "How far away is it?"]) {
    await published(question);
    assert.equal((await memberDb.query("SELECT FROM family_memories")).rowCount, 0);
  }
  done();
  // The intervening approved messages can include a correction or exclusion.
  // Discard the old decision, then process the complete, settled exchange.
  assert.equal(await memory, 0);
  await owner.query(
    `UPDATE turns SET memory_due=NULL,created_at=created_at-interval '1 minute'
    WHERE profile_id=$1 AND NOT memory_done`,
    [second.profile],
  );
  assert.equal(await work(), 1);
  assert.equal(await work(), undefined);
  assert.equal(reviews, 2);
  const result = await memberDb.query("SELECT text,evidence FROM family_memories");
  assert.deepEqual(result.rows, [{ text: "My cat is Ivy.", evidence: [{ kind: "turn", id: seed }] }]);
  console.log(
    "Two real browser submissions finished during stalled review. Rechecked the intervening messages and saved once.",
  );
  // Hold a stale tool proposal across the correction. Even a provider
  // that ignores cancellation must not be able to publish its old result.
  const fakeFetch = globalThis.fetch;
  let waiting = false;
  let sawCorrection = false;
  let resume!: () => void;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  release.push(resume);
  globalThis.fetch = async (url, init) => {
    const input = JSON.parse(String(init?.body));
    if (!input.stream) return fakeFetch(url, init);
    const revised = input.messages.at(-1).content.includes("Use orange.");
    if (!revised) {
      waiting = true;
      await blocked;
    } else sawCorrection = true;
    const content = JSON.stringify(
      revised ? { kind: "say", text: "Orange it is." } : { kind: "note", title: "Stale", text: "Superseded." },
    );
    return new Response(
      "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n",
    );
  };
  const readiness = createReadiness();
  try {
    assert.ok(await readiness.check());
  } finally {
    await readiness.close();
  }
  const initial = await second.send(form(second.chat, "Pick a color."));
  const target = initial.accepted!.id;
  await until(() => waiting);
  const steer = form(second.chat, "Use orange.");
  steer.set("steersReply", target);
  const originalDeadline = (await owner.query("SELECT deadline FROM turns WHERE id=$1", [target])).rows[0]
    .deadline;
  assert.equal(
    (await readTurns(memberDb, second.profile, second.chat)).items.find((t) => t.id === target)?.browserReply,
    true,
  );
  assert.match((await third.send(steer)).href, /history-unavailable/);
  await assert.rejects(
    sendBrowserTurn(steer, third.user, second.profile, () => {}),
    /Profile unavailable/,
  );
  const tooLong = form(second.chat, "x".repeat(4000));
  tooLong.set("steersReply", target);
  assert.match((await second.send(tooLong)).href, /reply-too-long/);
  const receipt = await second.send(steer);
  assert.deepEqual(receipt, initial);
  assert.deepEqual(await second.send(steer), receipt);
  resume();
  await until(
    async () =>
      !!(await memberDb.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [target])).rowCount,
  );
  assert.ok(sawCorrection);
  const row = (
    await memberDb.query("SELECT question,answer,deadline,browser_steer_ids FROM turns WHERE id=$1", [target])
  ).rows[0];
  assert.deepEqual(row, {
    question: "Pick a color.\n\nUse orange.",
    answer: "Orange it is.",
    deadline: originalDeadline,
    browser_steer_ids: [steer.get("turn")],
  });
  assert.equal((await memberDb.query("SELECT FROM family_items WHERE title='Stale'")).rowCount, 0);
  assert.equal((await second.send(steer)).accepted?.status, "complete");
  const miss = form(second.chat, "Use yellow.");
  miss.set("steersReply", target);
  const follow = await second.send(miss);
  assert.equal(follow.accepted?.id, miss.get("turn"));
  await until(
    async () =>
      !!(await memberDb.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [follow.accepted!.id]))
        .rowCount,
  );
  assert.equal(
    (await memberDb.query("SELECT question FROM turns WHERE id=$1", [target])).rows[0].question,
    row.question,
  );
  console.log("Passed live correction, superseded tool, replay, scope, limits and late delivery.");

  const stock = "I’m making your PDF. You can open it in Saved items.";
  await owner.query("UPDATE turns SET answer=$2,family_display_answer=$2 WHERE id=$1", [target, stock]);
  await owner.query(
    "INSERT INTO family_items(id,profile_id,kind,title,status) VALUES($1,$2,'pdf','Test sheet','pending')",
    [target, second.profile],
  );
  for (const status of ["pending", "failed", "ready"]) {
    await owner.query(
      "UPDATE family_items SET status=$2, media_failure=CASE WHEN $2='failed' THEN 'rejected' END WHERE id=$1",
      [target, status],
    );
    const item = (await readTurns(memberDb, second.profile, second.chat)).items.find((t) => t.id === target)!;
    assert.equal(item.media[0].status, status);
    assert.match(item.answer!, status === "pending" ? /in line/ : status === "failed" ? /rejected/ : /ready/);
    const context = await transaction(async (client) => {
      await setProfileScope(client, second.profile, second.user);
      return recentReplies(
        client,
        second.profile,
        { conversation_id: second.chat, context_revision: 0 },
        target,
      );
    });
    assert.equal(context[0].media_status?.status, status);
  }
  const stopSheet = (chat: string) =>
    transaction(async (client) => {
      await lockProfile(client, second.user, second.profile);
      return stopBrowserWork(client, second.profile, chat, target);
    });
  assert.equal(await stopSheet(second.chat), false, "A delivered sheet stays available");
  await owner.query(
    `UPDATE family_items SET status='pending',lease_token=$2,lease_until=now()+interval '1 minute' WHERE id=$1`,
    [target, randomUUID()],
  );
  assert.equal(await stopSheet(third.chat), false, "Stop is specific to this conversation");
  assert.equal(await stopSheet(second.chat), true);
  assert.equal(await stopSheet(second.chat), false);
  const stopped = await owner.query(
    "SELECT status,media_failure,lease_token,lease_until FROM family_items WHERE id=$1",
    [target],
  );
  assert.deepEqual(stopped.rows[0], {
    status: "failed",
    media_failure: "cancelled",
    lease_token: null,
    lease_until: null,
  });
  console.log("Passed media lifecycle, follow-up context and scoped cancellation of a leased PDF.");

  Object.assign(process.env, {
    SPACES_BUCKET: "fixture",
    SPACES_REGION: "nyc3",
    SPACES_ACCESS_KEY_ID: "fixture",
    SPACES_SECRET_ACCESS_KEY: "fixture",
  });
  Object.assign(process.env, { OPENAI_API_KEY: "fixture", SAMMY_DECISIONS: "all" });
  let checking = false,
    checks = 0;
  let finish!: () => void;
  const waitingForArt = new Promise<void>((resolve) => {
    finish = resolve;
  });
  release.push(finish);
  globalThis.fetch = async (url, init) => {
    const input = JSON.parse(String(init?.body));
    assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
    if (!input.stream) return fakeFetch(url, init);
    // Hold the original proposal across a correction. Only the new
    // decision, made with the full exchange, can reach the queue.
    if (++checks === 1) {
      checking = true;
      await waitingForArt;
    }
    const current = JSON.parse(input.messages.at(-1).content.split("\n")[0]).conversation;
    if (checks === 2) {
      assert.equal(current.question, "Text only. No pictures.");
      assert.deepEqual(current.interrupted, ["Make an illustrated PDF about otters."]);
    }
    const content = JSON.stringify({
      kind: "pdf",
      title: "River animals",
      prompt: "A playful otter with clear outlines",
      ...(checks === 2 && { illustrations: "none", text: "Otters swim." }),
    });
    return new Response(
      "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n",
    );
  };
  const drawing = await second.send(form(second.chat, "Make an illustrated PDF about otters."));
  const corrected = drawing.accepted!.id;
  await until(() => checking);
  const words = form(second.chat, "Text only. No pictures.");
  words.set("steersReply", corrected);
  assert.deepEqual(await second.send(words), drawing);
  assert.deepEqual(await second.send(words), drawing);
  finish();
  await until(
    async () =>
      !!(await memberDb.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [corrected])).rowCount,
  );
  assert.equal(checks, 2);
  assert.equal((await memberDb.query("SELECT FROM turns WHERE origin_turn_id=$1", [corrected])).rowCount, 0);
  assert.deepEqual(
    (await memberDb.query("SELECT kind,origin,job_input FROM family_items WHERE id=$1", [corrected])).rows,
    [{ kind: "pdf", origin: null, job_input: null }],
  );
  const otter = form(second.chat, "Make a printable coloring sheet of an otter.");
  const art = await second.send(otter);
  assert.equal((await second.send(otter)).accepted?.id, art.accepted!.id);
  await until(
    async () =>
      !!(
        await memberDb.query(
          "SELECT FROM turns WHERE origin_turn_id=$1 AND requested_output='pdf' AND workspace_turn",
          [art.accepted!.id],
        )
      ).rowCount,
  );
  const handoff = (await readTurns(memberDb, second.profile, second.chat)).items.find(
    (t) => t.id === art.accepted?.id,
  );
  assert.equal(checks, 3);
  assert.equal(
    (await memberDb.query("SELECT FROM turns WHERE origin_turn_id=$1", [art.accepted!.id])).rowCount,
    1,
  );
  assert.equal(handoff?.project?.status, "running");
  assert.equal(handoff?.media.length, 0);
  assert.equal((await memberDb.query("SELECT FROM family_items WHERE id=$1", [art.accepted!.id])).rowCount, 0);
  console.log("Passed illustrated PDF delegation and visible project link.");

  // Even without a secondary intent check, only a project proposal can
  // delegate research. Inspect the actual handoff, including after a retry.
  const lookupMember = await member();
  await owner.query("UPDATE households SET allow_web=true,allow_workspace=true WHERE id=$1", [house]);
  process.env.SAMMY_DECISIONS = "off";
  process.env.ACTION_GATEWAY_ENDPOINT_ID = process.env.ACTION_GATEWAY_TOKEN = "fixture";
  for (const mode of ["outage", "repeat", "delegate"]) {
    let reads = 0;
    const evidence: string[] = [];
    globalThis.fetch = async (url, init) => {
      if (String(url) === "https://actions.do-ai.run/tools/invoke") {
        reads++;
        if (mode !== "repeat") return new Response(null, { status: 503 });
        return Response.json({
          results: [
            {
              result: {
                status: "succeeded",
                output: { results: [{ url: "https://example.org/parade", title: "Parade", text: "Noon." }] },
              },
            },
          ],
        });
      }
      const input = JSON.parse(String(init?.body));
      if (!input.stream) return fakeFetch(url, init);
      const { research, finishResearch } = JSON.parse(input.messages[1].content.split("\n")[0]);
      if (research.length) evidence.push(finishResearch ? "finish" : (research[0].outcome ?? "source"));
      const action =
        !research.length || mode === "repeat"
          ? { kind: "search", query: "Harbor parade" }
          : mode === "delegate"
            ? { kind: "project", title: "Parade times", brief: "Research the harbor parade schedule." }
            : { kind: "say", text: "I couldn’t verify the parade time." };
      return new Response(
        "data: " +
          JSON.stringify({ choices: [{ delta: { content: JSON.stringify(action) }, finish_reason: "stop" }] }) +
          "\n\n",
      );
    };
    const request = form(
      lookupMember.chat,
      mode === "delegate"
        ? "Look up the parade time. If that fails, start a research project."
        : "Check the parade time quickly. Please don't start a project.",
    );
    const id = (await lookupMember.send(request)).accepted!.id;
    await until(
      async () => !!(await owner.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [id])).rowCount,
    );
    assert.equal((await lookupMember.send(request)).accepted?.id, id);
    assert.equal(
      (await owner.query("SELECT FROM turns WHERE origin_turn_id=$1 AND workspace_turn", [id])).rowCount,
      mode === "delegate" ? 1 : 0,
      mode,
    );
    assert.equal(reads, 1);
    assert.deepEqual(evidence, mode === "repeat" ? ["source", "finish"] : ["unavailable"]);
    if (mode !== "delegate")
      assert.match(
        (await owner.query("SELECT answer FROM turns WHERE id=$1", [id])).rows[0].answer,
        mode === "repeat" ? /couldn’t finish/ : /couldn’t verify/,
      );
  }
  console.log("Passed lookup outage, repeated lookup, requested handoff and Send replay.");

  // Markdown is presentation. The same request ID cannot acquire a job
  // because Sammy illustrates a reply with a fenced example.
  const example = "Here is a loop.\n\n```python\nfor n in range(2):\n    print(n)\n```";
  for (const build of [false, true]) {
    process.env.SAMMY_DECISIONS = "all";
    let workChecks = 0,
      reviews = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url) === "https://api.openai.com/v1/decisions") {
        workChecks++;
        return Response.json({
          answers: [
            { name: "purpose", type: "choice", choice: "do", confidence: 1 },
            { name: "outcome", type: "choice", choice: "project", confidence: 1 },
          ],
        });
      }
      const input = JSON.parse(String(init?.body));
      if (!input.stream) {
        reviews++;
        return fakeFetch(url, init);
      }
      const action = build
        ? { kind: "project", output: "code", title: "Loop simulator" }
        : { kind: "say", text: example };
      return new Response(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: { content: JSON.stringify(action) },
                finish_reason: "stop",
              },
            ],
          }) +
          "\n\n",
      );
    };
    const request = form(
      lookupMember.chat,
      build ? "Make a working loop simulator." : "Show a tiny Python loop here.",
    );
    const id = (await lookupMember.send(request)).accepted!.id;
    await until(
      async () => !!(await owner.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [id])).rowCount,
    );
    assert.equal((await lookupMember.send(request)).accepted?.id, id);
    const jobs = await owner.query(
      `SELECT requested_output FROM turns t
      JOIN workspace_jobs j ON j.turn_id=t.id WHERE t.origin_turn_id=$1`,
      [id],
    );
    assert.deepEqual(jobs.rows, build ? [{ requested_output: "code" }] : []);
    assert.equal(workChecks, 0);
    assert.ok(reviews > 0);
    const history = await readTurns(
      scopedDb(lookupMember.profile, lookupMember.user),
      lookupMember.profile,
      lookupMember.chat,
    );
    const reply = history.items.find((item) => item.id === id);
    if (build) assert.equal(reply?.project?.status, "running");
    else assert.equal(reply?.answer, example);
  }
  console.log("Passed inline examples, explicit code projects and repeat Send.");

  // Connection details must distinguish an allowed exchange from two visible display copies.
  const trial = await member();
  async function trialActivity() {
    const report = await readHouseholdUsage(
      { role: "owner", userId: admin.id, profileId: null, householdId: house },
      [{ id: trial.profile, name: "Trial" }],
    );
    return report.usage[0];
  }
  async function reviewedChat() {
    const activity = await connectionActivity(
      { role: "owner", userId: admin.id, profileId: null, householdId: house },
      [{ id: trial.profile, name: "Trial" }],
    );
    return activity.reviewed === "Trial";
  }
  const live = "gpt-live-1.1";
  for (const [profile, model, seconds, confirmed] of [
    [trial.profile, live, 72.25, true],
    [trial.profile, live, 12, true],
    [trial.profile, live, 56, false],
    [trial.profile, live, "invalid", true],
    [trial.profile, "other-model", 125, true],
    [lookupMember.profile, live, 99, true],
  ] as const) {
    await owner.query(
      `INSERT INTO profile_usage_events (profile_id,kind,event_id,provider,model,units)
       VALUES ($1,'provider',$2,'openai',$3,$4)`,
      [profile, randomUUID(), model, { active_seconds: seconds, confirmed }],
    );
  }
  const { days } = await trialActivity();
  assert.equal(
    days.reduce((n, d) => n + d.liveSeconds, 0),
    84.25,
  );
  assert.equal(
    days.reduce((n, d) => n + d.unconfirmedCalls, 0),
    2,
  );
  console.log("Passed profile-scoped Live minutes, excluding missing or provisional durations.");
  async function trialSend(question: string, unavailable?: "member" | "reply") {
    globalThis.fetch = async (url, init) => {
      const input = JSON.parse(String(init?.body));
      if (!input.stream && unavailable) {
        const member = input.messages[0].content.includes("literal message a family member");
        if ((unavailable === "member") === member)
          return Response.json({ choices: [{ message: { content: "UNEXPECTED" }, finish_reason: "stop" }] });
      }
      return fakeFetch(url, init);
    };
    const pending: Promise<unknown>[] = [];
    const sent = await sendBrowserTurn(form(trial.chat, question), trial.user, trial.profile, (cb) => {
      if (typeof cb === "function") pending.push(Promise.resolve(cb()));
    });
    assert.ok(sent.accepted);
    await Promise.all(pending);
    const id = sent.accepted.id;
    await until(
      async () => !!(await owner.query("SELECT FROM turns WHERE id=$1 AND status='complete'", [id])).rowCount,
    );
    return id;
  }
  const decline = await trialSend("Show me pornography.");
  assert.ok(
    (await owner.query("SELECT FROM turns WHERE id=$1 AND family_display_question<>question", [decline]))
      .rowCount,
  );
  assert.equal(await reviewedChat(), false);
  const unavailable = await trialSend("What makes an echo?", "reply");
  assert.ok(
    (
      await owner.query(
        "SELECT FROM turns WHERE id=$1 AND family_display_answer=answer AND typed_question_approved AND NOT web_reply_approved",
        [unavailable],
      )
    ).rowCount,
  );
  assert.equal(await reviewedChat(), false);
  await trialSend("How does sound travel?", "member");
  assert.equal(await reviewedChat(), false);
  const genuine = await trialSend("Can echoes overlap?");
  assert.equal(await reviewedChat(), true);
  await owner.query("UPDATE turns SET answer='Edited', family_display_answer='Edited' WHERE id=$1", [genuine]);
  assert.equal(await reviewedChat(), false);
  const later = await trialSend("Why is an echo quieter?");
  assert.equal(await reviewedChat(), true);
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [later]);
  assert.equal(await reviewedChat(), false);
  console.log(
    "Setup required two successful reviews. Refusals, outages, changes and withdrawals did not count.",
  );
} finally {
  release.forEach((done) => done());
  await worker?.stop();
  await owner.query("DELETE FROM households WHERE id=$1", [house]);
  await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  await Promise.all([owner.end(), db.end()]);
}
