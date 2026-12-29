// Disposable, socket-only PostgreSQL. Only the semantic/provider replies are
// fixtures. The model-turn orchestration, publication and project queue run.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fictionalProjectSettings } from "./fixtures/services";
import { memoryHousehold } from "./fixtures/memory-household";
import { transaction } from "../lib/db";
import { directTurnScope } from "../lib/agent-binding";
import { runFamilyModelTurn } from "../lib/family-model-turn";
import { retryCandidate, retryFailedProject, startProject } from "../lib/project-threads";

const lab = await memoryHousehold();
const { owner, house } = lab;
const transport = globalThis.fetch;
const original = "Make a canal map for the park open day, using the route in the file.";
const brief = "Show the old canal, starting with the northern lock.";
const title = "Canal walk";
type Reply = "yes" | "no" | "change" | "stale";
let reply: Reply;
let primary = 0;
let onChoice: (() => Promise<void>) | undefined;
fictionalProjectSettings();
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body));
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  if (body.stream) {
    primary++;
    const context = JSON.parse(body.messages.at(-1).content.split("\n")[0]).conversation;
    if (reply === "yes") assert.ok(context.availableTools.includes("retry_project"));
    if (reply === "stale") assert.ok(!context.availableTools.includes("retry_project"));
    if (onChoice) await onChoice();
    const content = JSON.stringify(
      reply === "yes"
        ? { kind: "retry_project" }
        : reply === "change"
          ? { kind: "project", title: "Different map", output: "pdf", brief: "A new map of the river." }
          : { kind: "say", text: "Okay, I’ll leave it there." },
    );
    return new Response(
      "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n",
    );
  }
  return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
};

async function exchange(project: boolean, legacyOffer = true) {
  const { profile, thread, user } = await lab.member(false);
  const sessionId = directTurnScope(profile);
  const begin = async (question: string, conversation: string) => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision,google_member_id,deadline)
      VALUES($1,$2,$3,$4,'running',$5,0,$6,now()+interval '2 minutes')`,
      [id, profile, conversation, question, sessionId, user],
    );
    return { id, profileId: profile, sessionId };
  };
  const request = await begin(original, thread);
  await owner.query("INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,'route.txt',$3)", [
    profile,
    request.id,
    Buffer.from("Lock 17 to Lock 23"),
  ]);
  assert.ok(
    await transaction((c) => startProject(c, request, { title, output: "pdf" }, undefined, title, brief)),
  );
  const {
    rows: [job],
  } = await owner.query(
    "UPDATE turns SET status='failed' WHERE origin_turn_id=$1 RETURNING id,conversation_id",
    [request.id],
  );
  const conversation = project ? job.conversation_id : thread;
  const jobs = async () =>
    (
      await owner.query(
        `SELECT id,question,conversation_id,project_retry_of,project_brief,requested_output
    FROM turns WHERE profile_id=$1 AND origin_turn_id IS NOT NULL AND id<>$2`,
        [profile, job.id],
      )
    ).rows;
  const send = async (question: string, choice: Reply) => {
    reply = choice;
    const scope = await begin(question, conversation);
    assert.equal(await runFamilyModelTurn(scope), true);
    const {
      rows: [result],
    } = await owner.query("SELECT status,answer,retry_request_id,steers_turn_id FROM turns WHERE id=$1", [
      scope.id,
    ]);
    assert.equal(result.status, "complete");
    assert.equal(result.steers_turn_id, null);
    return { ...result, scope };
  };
  // Pending offers from earlier releases remain bound to their original
  // attempts. New explicit retries go directly through the primary.
  const offer = { scope: { id: randomUUID() }, answer: "Should I try the original instructions again?" };
  if (legacyOffer)
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision,
      answer,family_display_answer,answered_at,tool_outcomes)
      VALUES($1,$2,$3,'Could you?', 'complete',$4,0,$5,$5,now(),$6)`,
      [
        offer.scope.id,
        profile,
        conversation,
        sessionId,
        offer.answer,
        JSON.stringify([
          { tool: "project_retry_confirmation", outcome: offer.answer, failed: job.id, request: request.id },
        ]),
      ],
    );
  assert.deepEqual(await jobs(), []);
  return { request, job, thread, profile, conversation, offer, jobs, send, begin };
}

try {
  await owner.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
  for (const project of [false, true]) {
    for (const legacy of [false, true]) {
      const { send, jobs, job, request } = await exchange(project, legacy);
      const accepted = await send(legacy ? "That’s the one, go ahead." : "Try again.", "yes");
      assert.equal(accepted.retry_request_id, request.id);
      assert.equal(await runFamilyModelTurn(accepted.scope), false);
      const [child] = await jobs();
      assert.equal(child.project_retry_of, job.id);
      assert.equal(child.question, original);
      assert.equal(child.project_brief, brief);
      assert.equal(child.conversation_id, job.conversation_id);
      assert.equal(child.requested_output, "pdf");
      const { rows } = await owner.query("SELECT content FROM chat_files WHERE turn_id=$1", [child.id]);
      assert.deepEqual(rows, [{ content: Buffer.from("Lock 17 to Lock 23") }]);
      // A turn in the same project can be admitted after the worker finishes.
      if (project)
        await owner.query("UPDATE turns SET status='complete',answer='Done.' WHERE id=$1", [child.id]);
      await send("Yes, please.", "no");
      assert.equal((await jobs()).length, 1);
    }
    for (const reason of ["no", "expired", "withdrawn", "changed", "superseded", "race"] as const) {
      const { send, jobs, job, request, offer, begin, thread, conversation } = await exchange(project);
      if (reason === "expired")
        await owner.query("UPDATE turns SET answered_at=now()-interval '20 minutes' WHERE id=$1", [
          offer.scope.id,
        ]);
      if (reason === "withdrawn")
        await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [offer.scope.id]);
      if (reason === "superseded") {
        const elsewhere = await begin("Retry this task.", project ? thread : job.conversation_id);
        assert.ok(await transaction((c) => retryFailedProject(c, elsewhere)));
        const [other] = await jobs();
        await owner.query("UPDATE turns SET status='complete',answer='Done.' WHERE id=$1", [other.id]);
      }
      if (reason === "race")
        onChoice = async () => {
          await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [request.id]);
        };
      const before = primary;
      if (reason === "no") {
        await send("On reflection, let’s leave it.", "no");
        await send("Yes.", "stale");
      } else if (reason === "changed") {
        await send("Yes, except map the river instead.", "change");
        assert.equal(primary, before + 1);
        const [replacement] = await jobs();
        assert.equal(replacement.project_retry_of, null);
        assert.equal(replacement.question, "Yes, except map the river instead.");
        continue;
      } else {
        await send("Sure!", reason === "race" ? "yes" : "stale");
      }
      onChoice = undefined;
      assert.equal(primary, before + (reason === "no" ? 2 : 1));
      assert.equal((await jobs()).length, reason === "superseded" ? 1 : 0);
      assert.notEqual(offer.scope.id, request.id);
      assert.equal(conversation, project ? job.conversation_id : thread);
    }
    const { begin, conversation, jobs } = await exchange(project);
    const pending = await begin("Yes", conversation);
    const pinned = await transaction((c) => retryCandidate(c, pending));
    assert.ok(pinned?.confirmation);
    await owner.query("UPDATE households SET allow_workspace=false WHERE id=$1", [house]);
    assert.equal(await transaction((c) => retryFailedProject(c, pending, pinned)), false);
    await owner.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
    assert.deepEqual(await jobs(), []);
  }
  // Both chats can see a failed attempt, but the database admits a single
  // foreground turn. Even two workers racing for that turn execute once.
  const race = await exchange(false);
  reply = "no";
  const secondOffer = await race.begin("Could we give it another go?", race.job.conversation_id);
  assert.ok(await runFamilyModelTurn(secondOffer));
  reply = "yes";
  const left = await race.begin("Yes", race.thread);
  await assert.rejects(race.begin("Please do", race.job.conversation_id), {
    code: "23505",
    constraint: "one_active_turn_per_profile",
  });
  const pinned = await transaction((c) => retryCandidate(c, left));
  assert.ok(pinned);
  assert.equal(pinned.confirmation, race.offer.scope.id);
  assert.equal(pinned.failed_id, race.job.id);
  const accepted = await Promise.all([runFamilyModelTurn(left), runFamilyModelTurn(left)]);
  assert.equal(accepted.filter(Boolean).length, 1);
  const attempts = await race.jobs();
  assert.deepEqual(
    attempts.map((job) => job.project_retry_of),
    [race.job.id],
  );
  await owner.query("UPDATE turns SET status='complete',answer='Done.' WHERE id=$1", [attempts[0].id]);
  reply = "stale";
  const late = await race.begin("Please do", race.job.conversation_id);
  assert.equal(await transaction((c) => retryCandidate(c, late)), undefined);
  assert.ok(await runFamilyModelTurn(late));
  assert.equal((await race.jobs()).length, 1);
  assert.equal(
    (await owner.query("SELECT steers_turn_id FROM turns WHERE id=$1", [late.id])).rows[0].steers_turn_id,
    null,
  );

  console.log("Retry confirmations passed in main chat and project threads.");
} finally {
  globalThis.fetch = transport;
  await lab.close();
}
