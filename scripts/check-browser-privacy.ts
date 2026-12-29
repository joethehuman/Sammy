// Exercise the real job and RLS paths with a fictional household. The model
// boundary is an in-memory prompt and a deterministic memory lookup.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { directTurnScope } from "../lib/agent-binding";
import { BrowserTurnDetached, BrowserTurnExecution, saveBrowserTurnRead } from "../lib/browser-turn-state";
import { enqueueBrowserTurn } from "../lib/browser-turn-worker";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { familyContext, liveTurn } from "../lib/family-context";
import { insertManagedTurn } from "../lib/managed-turn";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, house, account, close, member } = await memoryHousehold();
const signal = AbortSignal.timeout(20_000);
const input = {
  instructions: "Original",
  contract: "Rules",
  capabilitiesFingerprint: "offline",
  history: [],
  current: "Sailing",
};
const fact = "I enjoy sailing small boats.";

try {
  const admin = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const child = await member(),
    sibling = await member();
  const db = scopedDb(child.profile, admin.user);
  const change = (value: boolean) =>
    db.query("UPDATE profiles SET memory_enabled=$2 WHERE id=$1", [child.profile, value]);

  async function begin(person: typeof child) {
    const scope = {
      id: randomUUID(),
      profileId: person.profile,
      sessionId: directTurnScope(person.profile),
      browserClaim: randomUUID(),
    };
    const job = new BrowserTurnExecution(scope, signal);
    const initial = await transaction(async (client) => {
      await setProfileScope(client, person.profile);
      assert.ok(
        await insertManagedTurn(client, {
          ...scope,
          revision: 0,
          conversationId: person.thread,
          question: "Sailing",
        }),
      );
      await enqueueBrowserTurn(client, person.profile, scope.id);
      await client.query("UPDATE browser_turn_jobs SET claim_token=$2 WHERE turn_id=$1", [
        scope.id,
        scope.browserClaim,
      ]);
      const live = await liveTurn(client, scope, "conversation");
      assert.ok(live);
      return job.context(client, async () => ({
        context: { ...(await familyContext(client, scope, live)), isMain: true },
        instructions: "Original",
      }));
    });
    await job.input("first", { ...input, current: JSON.stringify(initial.context.facts) });
    return { job, scope, facts: initial.context.facts };
  }

  async function checkStopped({ job, scope }: Awaited<ReturnType<typeof begin>>) {
    const row = (
      await owner.query(
        `SELECT t.status,t.reply_preview,j.turn_id FROM turns t
      LEFT JOIN browser_turn_jobs j ON j.turn_id=t.id WHERE t.id=$1`,
        [scope.id],
      )
    ).rows[0];
    assert.deepEqual(row, { status: "cancelled", reply_preview: null, turn_id: null });
    await assert.rejects(job.input("first", input), BrowserTurnDetached);
    await assert.rejects(
      job.read("lookup", () => assert.fail("Stale lookup must not run")),
      BrowserTurnDetached,
    );
    await assert.rejects(
      job.review("Draft", () => assert.fail("Stale review must not run")),
      BrowserTurnDetached,
    );
    const retry = new BrowserTurnExecution({ ...scope, browserClaim: randomUUID() }, signal);
    await assert.rejects(retry.input("first", input), BrowserTurnDetached);
  }

  const unaffected = await begin(child);
  assert.equal(unaffected.facts.length, 0);
  await change(false);
  assert.equal((await unaffected.job.input("first", input)).current, "[]");
  await owner.query("UPDATE turns SET status='complete',answer='Done',answered_at=now() WHERE id=$1", [
    unaffected.scope.id,
  ]);
  await change(true);

  await db.query("INSERT INTO family_memories(profile_id,text,source) VALUES ($1,$2,'explicit')", [
    child.profile,
    fact,
  ]);
  const started = await begin(child);
  const siblingReply = await begin(sibling);
  assert.equal(started.facts[0].text, fact);
  assert.equal(siblingReply.facts.length, 0);
  await owner.query("UPDATE turns SET reply_preview='Preview' WHERE id=$1", [started.scope.id]);
  // New learning and a switch to manual memory leave approved facts usable.
  await db.query(
    "INSERT INTO family_memories(profile_id,text,source) VALUES ($1,'I enjoy puzzles.','automatic')",
    [child.profile],
  );
  await db.query("UPDATE profiles SET allow_auto_memory=false WHERE id=$1", [child.profile]);
  assert.equal(JSON.parse((await started.job.input("first", input)).current)[0].text, fact);
  // Re-enabling must never resurrect the old prompt, review or result.
  await change(false);
  await change(true);
  await checkStopped(started);
  assert.equal((await siblingReply.job.input("first", input)).current, "[]");
  assert.equal(
    (await db.query("SELECT count(*) FROM family_memories WHERE profile_id=$1", [child.profile])).rows[0].count,
    "2",
  );
  assert.equal(
    (await owner.query("SELECT status FROM turns WHERE id=$1", [unaffected.scope.id])).rows[0].status,
    "complete",
  );

  const edited = await begin(child);
  await db.query("DELETE FROM family_memories WHERE profile_id=$1", [child.profile]);
  await checkStopped(edited);
  const lookup = await begin(child);
  assert.equal(lookup.facts.length, 0);
  const result = {
    sources: [],
    recall: [{ id: randomUUID(), kind: "memory" as const, text: fact, title: "Sports" }],
  };
  await lookup.job.read("lookup", async () =>
    transaction(async (client) => {
      assert.ok(await liveTurn(client, lookup.scope));
      await saveBrowserTurnRead(client, lookup.scope.id, "lookup", result);
      return result;
    }),
  );
  assert.deepEqual(await lookup.job.read("lookup", () => assert.fail("Repeated lookup")), result);
  await change(false);
  await checkStopped(lookup);

  // Every cached primary decision has identity, even with no optional memory.
  // A changed profile cannot be repaired by restoring the old value later.
  const personal = await begin(child);
  assert.deepEqual(personal.facts, []);
  await db.query("UPDATE profiles SET preferred_name=preferred_name,color='#221144' WHERE id=$1", [
    child.profile,
  ]);
  assert.equal((await personal.job.input("first", input)).current, "[]");
  await owner.query("UPDATE turns SET reply_preview='Prior name' WHERE id=$1", [personal.scope.id]);
  await db.query("UPDATE profiles SET preferred_name='Also Robin' WHERE id=$1", [child.profile]);
  await db.query("UPDATE profiles SET preferred_name=NULL WHERE id=$1", [child.profile]);
  await checkStopped(personal);
  const named = await begin(child);
  await db.query("UPDATE profiles SET name='River' WHERE id=$1", [child.profile]);
  await checkStopped(named);
  assert.equal((await siblingReply.job.input("first", input)).current, "[]");
  console.log("Passed cached identity revocation with memory off and unchanged profile saves.");
  console.log(
    "Passed job replay, initial and recalled facts, automatic learning, manual mode, deletion, off/on, sibling and completed history.",
  );
} finally {
  await close();
}
