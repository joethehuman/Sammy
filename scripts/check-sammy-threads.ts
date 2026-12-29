// Exercise project lifecycle, recovery and isolation in a disposable household.
import { memoryHousehold } from "./fixtures/memory-household";
import { fictionalProjectSettings } from "./fixtures/services";
import assert from "node:assert/strict";
import { invalidateProfileContext } from "../lib/household";
import { randomUUID } from "node:crypto";
import { recordMediaOutcome, mediaFailureReason } from "../lib/family-media";
import { reserveProjectSpend } from "../lib/project-budget";
import { db } from "../lib/db";
import { setProfileScope } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { readTurns } from "../lib/chat-history";
import { postProjectResult, retryFailedProject, startProject } from "../lib/project-threads";

const lab = await memoryHousehold();
fictionalProjectSettings();
const { user: owner } = await lab.account();
await lab.owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
  lab.house,
  owner,
]);
const { profile } = await lab.member(),
  { profile: other } = await lab.member();
const c = await db.connect();
try {
  await c.query("BEGIN");
  await setProfileScope(c, other, owner);
  const foreignThread = (
    await c.query(
      "INSERT INTO conversations(profile_id,project_title) VALUES($1,'Other project') RETURNING id",
      [other],
    )
  ).rows[0].id;
  await setProfileScope(c, profile, owner);
  const {
    rows: [home],
  } = await c.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]);
  const session = directTurnScope(profile);
  async function send(question: string, conversation = home.id) {
    const id = randomUUID();
    await c.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,status,question,created_at)
      SELECT $1,p.id,$2,p.context_revision,$3,'running',$4,clock_timestamp() FROM profiles p WHERE p.id=$5`,
      [id, conversation, session, question, profile],
    );
    return { id, profileId: profile, sessionId: session };
  }
  const first = await send("Compare the two schedules.");
  await c.query("INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,'schedule.csv',$3)", [
    profile,
    first.id,
    Buffer.from("day,minutes\nMonday,15"),
  ]);
  assert.ok(
    await startProject(
      c,
      first,
      { title: "Schedules", threadId: null, output: "xlsx" },
      undefined,
      "Schedules",
    ),
  );
  assert.equal(await startProject(c, first, { title: "Duplicate" }), false);
  const {
    rows: [job],
  } = await c.query("SELECT id,conversation_id FROM turns WHERE origin_turn_id=$1", [first.id]);
  assert.notEqual(job.conversation_id, home.id);
  assert.equal((await c.query("SELECT 1 FROM chat_files WHERE turn_id=$1", [job.id])).rowCount, 1);
  process.env.SAMMY_PROJECT_BUDGET_USD = "0.03";
  process.env.SAMMY_PROJECT_WEB_CALL_USD = "0.02";
  assert.ok(await reserveProjectSpend(c, job.id, "web"));
  assert.equal(await reserveProjectSpend(c, job.id, "web"), false);
  assert.equal(await reserveProjectSpend(c, job.id, "image"), false);
  const concurrent = await send("Continue that project.");
  assert.ok(await startProject(c, concurrent, { threadId: job.conversation_id }));
  assert.equal((await c.query("SELECT 1 FROM turns WHERE origin_turn_id=$1", [concurrent.id])).rowCount, 0);
  assert.equal(
    (await c.query("SELECT steers_turn_id FROM turns WHERE id=$1", [concurrent.id])).rows[0].steers_turn_id,
    job.id,
  );
  assert.equal(
    (await c.query("SELECT requested_output FROM turns WHERE id=$1", [job.id])).rows[0].requested_output,
    "xlsx",
  );
  const switchToChat = await send("Just give me the answer here.");
  assert.ok(await startProject(c, switchToChat, { threadId: job.conversation_id, answerOnly: true }));
  assert.equal(
    (await c.query("SELECT requested_output FROM turns WHERE id=$1", [job.id])).rows[0].requested_output,
    null,
  );
  await c.query(
    "UPDATE turns SET status='complete',answer='Total is 42.',family_display_answer='Total is 42.' WHERE id=$1",
    [job.id],
  );
  const mediaId = randomUUID();
  await c.query("UPDATE turns SET tool_outcomes=$2::jsonb WHERE id=$1", [
    job.id,
    JSON.stringify([{ artifactId: mediaId, tool: "image", outcome: "queued" }]),
  ]);
  await postProjectResult(c, profile, job.id);
  await postProjectResult(c, profile, job.id);
  const reason = mediaFailureReason(new Error("Image tool disabled."), "image", "generated");
  assert.match(reason, /Parental controls/);
  await recordMediaOutcome(c, profile, mediaId, "image", reason);
  const receipts = await c.query(
    "SELECT tool_outcomes->-1->>'outcome' AS outcome FROM turns WHERE id=$1 OR project_result_for=$1",
    [job.id],
  );
  assert.deepEqual(receipts.rows, [{ outcome: reason }, { outcome: reason }]);
  const updates = await c.query(
    "SELECT question,answer,family_display_answer FROM turns WHERE project_result_for=$1 AND conversation_id=$2",
    [job.id, home.id],
  );
  assert.deepEqual(updates.rows, [
    { question: "Project update", answer: "Total is 42.", family_display_answer: "Total is 42." },
  ]);
  const file = await c.query(
    "INSERT INTO chat_files(profile_id,turn_id,name,content,output,family_preview_approved,family_display_name) VALUES($1,$2,'Schedule.xlsx',$3,true,true,'Schedule.xlsx') RETURNING id",
    [profile, job.id, Buffer.from("test content")],
  );
  const page = await readTurns(
    { query: (sql, values) => c.query(sql, values) },
    profile,
    home.id,
    undefined,
    () => {},
  );
  assert.equal(
    page.items.find((t) => t.project_update && t.project?.id === job.conversation_id)?.project?.title,
    "Schedules",
  );
  assert.equal(
    page.items.find((t) => t.project_update && t.project?.id === job.conversation_id)?.files[0]?.id,
    file.rows[0].id,
  );
  const revision = await send("Add one more row.", job.conversation_id);
  assert.ok(await startProject(c, revision, { title: "Revised schedule", output: "xlsx" }));
  const {
    rows: [revised],
  } = await c.query("SELECT id,requested_output,conversation_id FROM turns WHERE origin_turn_id=$1", [
    revision.id,
  ]);
  assert.equal(revised.conversation_id, job.conversation_id);
  assert.equal(revised.requested_output, "xlsx");
  await c.query("UPDATE turns SET status='complete',answer='Updated.' WHERE id=$1", [revised.id]);
  await postProjectResult(c, profile, revised.id);
  assert.equal(
    (await c.query("SELECT conversation_id FROM turns WHERE project_result_for=$1", [revised.id])).rows[0]
      .conversation_id,
    home.id,
  );
  const next = await send("Double the total.");
  assert.ok(await startProject(c, next, { threadId: job.conversation_id }));
  assert.equal(
    (await c.query("SELECT conversation_id FROM turns WHERE origin_turn_id=$1", [next.id])).rows[0]
      .conversation_id,
    job.conversation_id,
  );
  const denied = await send("Use another profile’s project.");
  await startProject(c, denied, { threadId: foreignThread });
  assert.equal((await c.query("SELECT 1 FROM turns WHERE origin_turn_id=$1", [denied.id])).rowCount, 0);
  const original = await send("Make a Friday reading schedule from the attached list.");
  await c.query("INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,'books.csv',$3)", [
    profile,
    original.id,
    Buffer.from("title\nExample"),
  ]);
  await startProject(c, original, { title: "Reading calendar", output: "xlsx" });
  const {
    rows: [failed],
  } = await c.query("SELECT id,conversation_id FROM turns WHERE origin_turn_id=$1", [original.id]);
  await c.query("UPDATE turns SET status='failed' WHERE id=$1", [failed.id]);
  await postProjectResult(c, profile, failed.id);
  // The member deletes only the child project, then retries from Sammy.
  await setProfileScope(c, profile, owner);
  assert.equal(
    (
      await c.query("DELETE FROM conversations WHERE profile_id=$1 AND id=$2", [
        profile,
        failed.conversation_id,
      ])
    ).rowCount,
    1,
  );
  assert.equal((await c.query("SELECT 1 FROM turns WHERE project_result_for=$1", [failed.id])).rowCount, 0);
  assert.match(
    (await c.query("SELECT answer FROM turns WHERE id=$1", [original.id])).rows[0].answer,
    /couldn’t finish/,
  );
  const retry = await send("Try it again please. It didn’t work.");
  assert.equal(await retryFailedProject(c, retry), true);
  const {
    rows: [replacement],
  } = await c.query("SELECT id,question,requested_output,conversation_id FROM turns WHERE origin_turn_id=$1", [
    retry.id,
  ]);
  assert.notEqual(replacement.conversation_id, failed.conversation_id);
  assert.equal(replacement.question, "Make a Friday reading schedule from the attached list.");
  assert.equal(replacement.requested_output, "xlsx");
  assert.equal(
    (await c.query("SELECT name FROM chat_files WHERE turn_id=$1", [replacement.id])).rows[0].name,
    "books.csv",
  );
  await c.query("UPDATE turns SET status='failed' WHERE id=$1", [replacement.id]);
  await postProjectResult(c, profile, replacement.id);
  const again = await send("Retry");
  assert.equal(await retryFailedProject(c, again), true);
  const {
    rows: [continued],
  } = await c.query("SELECT id,question,conversation_id FROM turns WHERE origin_turn_id=$1", [again.id]);
  assert.equal(continued.question, replacement.question);
  assert.equal(continued.conversation_id, replacement.conversation_id);
  await c.query("UPDATE turns SET status='complete',answer='Done.' WHERE id=$1", [continued.id]);
  await postProjectResult(c, profile, continued.id);
  const newer = await send("What is the weather?");
  await c.query("UPDATE turns SET status='complete',answer='Clear.' WHERE id=$1", [newer.id]);
  const unrelated = await send("Try again");
  assert.equal(await retryFailedProject(c, unrelated), false);
  await c.query(
    'UPDATE turns SET project_checkpoint=$2,project_sources=\'[{"path":"note.txt"}]\',checkpoint_web=false,checkpoint_images=false WHERE id=$1',
    [job.id, Buffer.from("test source")],
  );
  await setProfileScope(c, other, owner);
  assert.equal((await c.query("SELECT project_checkpoint FROM turns WHERE id=$1", [job.id])).rowCount, 0);
  await setProfileScope(c, profile, owner);
  await invalidateProfileContext(c, profile, "Unrelated preference");
  const preserved = (
    await c.query("SELECT project_checkpoint,context_revision FROM turns WHERE id=$1", [job.id])
  ).rows[0];
  assert.deepEqual(preserved.project_checkpoint, Buffer.from("test source"));
  assert.notEqual(
    preserved.context_revision,
    (await c.query("SELECT context_revision FROM profiles WHERE id=$1", [profile])).rows[0].context_revision,
  );
  await setProfileScope(c, other, owner);
  assert.equal(
    (await c.query("SELECT 1 FROM turns WHERE project_result_for=$1 OR origin_turn_id=$2", [job.id, first.id]))
      .rowCount,
    0,
  );
  console.log(
    "Passed project creation, spend limits, attachment recovery, follow-up, retries and profile isolation.",
  );
} finally {
  await c.query("ROLLBACK");
  c.release();
  await lab.close();
}
