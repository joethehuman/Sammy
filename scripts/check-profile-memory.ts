// Real restricted roles on the private rehearsal database. No external calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { memoryHousehold } from "./fixtures/memory-household";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { lockProfile } from "../lib/household";
import {
  manageMemory,
  memoryPage,
  memoryOverview,
  type MemoryEdit,
  type VisibleMemory,
} from "../lib/memory-store";
import { processMemory } from "../lib/memory-worker";
import { directTurnScope } from "../lib/agent-binding";
import { applyFamilyDecision } from "../lib/family-broker";

const { member, owner, house, account, close } = await memoryHousehold();
try {
  const admin = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const { profile, user, thread } = await member();
  const other = await member();
  const db = scopedDb(profile, user);
  const inspect = () => memoryPage(profile, user, "", "", "", 0, true);
  const change = (item: VisibleMemory, edit?: MemoryEdit, actor: string = user) =>
    transaction(async (client) => {
      await lockProfile(client, actor, profile);
      return manageMemory(client, profile, item.id, item.version, edit);
    });
  const resume = (item: VisibleMemory, actor?: string) =>
    change(
      item,
      { resume: true, identityRevision: item.profile_revision, rulesRevision: item.rules_revision },
      actor,
    );
  const eligible = async () =>
    (await db.query("SELECT text FROM sammy_recall_memories ORDER BY text")).rows.map((row) => row.text);
  const identity = (name: string | null) =>
    db.query("UPDATE profiles SET preferred_name=$2 WHERE id=$1", [profile, name]);
  const old = "I use the nickname Pip.";
  const ordinary = "I enjoy maps.";
  const edited = "I prefer diagrams.";
  await identity("Pip");
  await db.query(
    `INSERT INTO family_memories(profile_id,text,source)
       VALUES($1,$2,'explicit'),($1,$3,'edited')`,
    [profile, old, edited],
  );
  await owner.query(
    "INSERT INTO family_memories(profile_id,text,source,profile_independent) VALUES($1,$2,'automatic',true)",
    [profile, ordinary],
  );
  assert.deepEqual(await eligible(), [ordinary, edited, old]);
  await identity("Pip");
  await db.query("UPDATE profiles SET color='#102030' WHERE id=$1", [profile]);
  assert.equal((await inspect()).items.length, 0);
  await identity(null);
  assert.deepEqual(await eligible(), [ordinary]);
  assert.equal((await memoryOverview(profile, admin.user))[0].paused_count, 2);
  assert.equal((await memoryPage(profile, other.user, "", "", "", 0, true)).items.length, 0);
  const paused = (await inspect()).items;
  const nickname = paused.find((item) => item.text === old)!;
  const diagrams = paused.find((item) => item.text === edited)!;
  assert.equal(nickname.paused, true);
  await assert.rejects(resume(diagrams, other.user), /unavailable/);
  assert.equal(
    await transaction(async (client) => {
      await setProfileScope(client, profile);
      return manageMemory(client, profile, diagrams.id, diagrams.version, {
        resume: true,
        identityRevision: diagrams.profile_revision,
        rulesRevision: diagrams.rules_revision,
      });
    }),
    false,
  );
  const broker = async (operation: "save" | "remove") => {
    const id = randomUUID(),
      sessionId = directTurnScope(profile);
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,status,context_revision)
       VALUES ($1,$2,$3,$4,'Use that memory','running',0)`,
      [id, profile, thread, sessionId],
    );
    const response = await applyFamilyDecision({ id, profileId: profile, sessionId }, "answer", {
      kind: "memory",
      operation,
      replaces: nickname.id,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await db.query("SELECT memory_request FROM turns WHERE id=$1", [id])).rows[0].memory_request,
      null,
    );
  };
  await broker("save");
  await broker("remove");
  // Replacing and clearing again cannot renew an earlier consent form.
  await identity("Jo");
  await identity(null);
  assert.equal(await resume(diagrams), false);
  const current = (await inspect()).items.find((item) => item.id === diagrams.id)!;
  const corrected = "I prefer diagrams in color.";
  assert.equal(
    await change(current, { text: corrected, topic: "help", identityRevision: current.profile_revision }),
    true,
  );
  assert.equal(await resume(current), false);
  assert.deepEqual(await eligible(), [ordinary]);
  const newer = (await inspect()).items.find((item) => item.id === diagrams.id)!;
  assert.equal(newer.text, corrected);
  const rules = scopedDb(profile, admin.user);
  await rules.query("UPDATE profiles SET memory_enabled=false WHERE id=$1", [profile]);
  assert.equal(await resume(newer), false);
  assert.deepEqual(await eligible(), []);
  assert.equal(await change(nickname), true);
  await rules.query("UPDATE profiles SET memory_enabled=true WHERE id=$1", [profile]);
  assert.deepEqual(await eligible(), [ordinary]);
  assert.equal(await resume(newer, admin.user), false);
  const [fresh] = (await inspect()).items;
  await owner.query("UPDATE family_memories SET terms='prior nickname' WHERE id=$1", [fresh.id]);
  assert.equal(await resume(fresh, admin.user), true);
  assert.equal((await db.query("SELECT terms FROM family_memories WHERE id=$1", [fresh.id])).rows[0].terms, "");
  assert.equal(await resume(fresh), false);
  assert.deepEqual(await eligible(), [ordinary, corrected]);
  assert.equal((await inspect()).items.length, 0);
  // A free-text edit is eligible now and no longer covered by old review.
  const maps = (await memoryOverview(profile, user)).find((item) => item.text === ordinary)!;
  assert.equal(
    await change(maps, {
      text: "I enjoy paper maps.",
      topic: "interests",
      identityRevision: maps.profile_revision,
    }),
    true,
  );
  assert.equal((await eligible()).length, 2);
  await identity("Joy");
  assert.equal((await inspect()).items.length, 2);
  assert.deepEqual(await eligible(), []);
  console.log(
    "Passed individual confirmation, stale profile and fact versions, blocked sibling and worker, off mode and removal.",
  );

  for (const stage of ["extract", "review"] as const) {
    const person = await member();
    const session = scopedDb(person.profile, person.user);
    const edit = () =>
      session.query("UPDATE profiles SET gender_or_pronouns='they/them' WHERE id=$1", [person.profile]);
    await owner.query("UPDATE profiles SET automatic_memory_after=now()-interval '1 day' WHERE id=$1", [
      person.profile,
    ]);
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,
        answer,family_display_answer,status,context_revision,created_at)
       VALUES(gen_random_uuid(),$1,$2,'fixture','My dog is Daisy.','My dog is Daisy.','OK','OK','complete',0,now()-interval '1 minute')`,
      [person.profile, person.thread],
    );
    const calls: string[] = [];
    const result = await processMemory(AbortSignal.timeout(5000), {
      extractMemory: async () => {
        calls.push("extract");
        if (stage === "extract") await edit();
        return {
          changes: [
            {
              operation: "add",
              text: "My dog is Daisy.",
              terms: "Daisy dog",
              topic: "people",
              evidence: [{ message: 1, quote: "My dog is Daisy." }],
            },
          ],
        };
      },
      reviewMemory: async (_profile, _model, _input, changes) => {
        calls.push("review");
        if (stage === "review") await edit();
        return changes;
      },
    });
    assert.equal(result, 0);
    assert.deepEqual(calls, stage === "extract" ? ["extract"] : ["extract", "review"]);
    assert.equal((await session.query("SELECT FROM family_memories")).rowCount, 0);
    assert.equal((await session.query("SELECT FROM sammy_memory_inputs WHERE valid")).rowCount, 0);
    assert.equal((await session.query("SELECT FROM sammy_member_statements")).rowCount, 1);
  }
  console.log("Passed identity changes during extraction and review without replaying earlier statements.");
} finally {
  await close();
}
