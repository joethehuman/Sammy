// All provider traffic is synthetic. Requires an empty migrated fixture with
// separate owner and runtime roles as described in docs/development/testing.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { memoryHousehold } from "./fixtures/memory-household";
import { db, transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { lockProfile } from "../lib/household";
import { directTurnScope } from "../lib/agent-binding";
import { applyFamilyDecision } from "../lib/family-broker";
import { searchRecall, readRecall } from "../lib/conversation-recall";
import { memoryOverview, memoryPage, memoryOrigins, manageMemory, memoryContext } from "../lib/memory-store";
import { processMemory } from "../lib/memory-worker";
import { deviceContext, startDeviceCall, endDeviceCall } from "../lib/device-conversation";
import { deviceContextChange } from "../lib/device-thread-context";
import type { MemoryInput } from "../lib/automatic-memory";
import { modelJobs } from "../lib/household-models";

const { owner, member, house, account, close } = await memoryHousehold();
const a = await member(),
  b = await member();
const { profile, thread, user } = a;
const read = scopedDb(profile, user);
const principal = await account();
const turn = { conversation_id: thread, context_revision: 0, allow_workspace: true, memory_enabled: true };
const scope = <T>(run: (client: PoolClient) => Promise<T>) =>
  transaction(async (c) => {
    await setProfileScope(c, profile, user);
    return run(c);
  });
const manage = (id: string, version: number, text?: string) =>
  transaction(async (c) => {
    await lockProfile(c, user, profile);
    return manageMemory(
      c,
      profile,
      id,
      version,
      text ? { text, topic: "people", identityRevision: 0 } : undefined,
    );
  });
const history = (query: string) => scope((c) => searchRecall(c, profile, turn, { scope: "history", query }));
const memory = (query: string) => scope((c) => searchRecall(c, profile, turn, { scope: "memories", query }));
const get = async (text: string, values: unknown[] = []) => (await owner.query(text, values)).rows[0];
const facts = async () => (await read.query("SELECT * FROM family_memories ORDER BY updated_at,id")).rows;
const run = () => processMemory(AbortSignal.timeout(15000));
const spouse = "My wife is Rowan.",
  team = "I really like the Seals.";
const signal = AbortSignal.timeout(60000);

async function message(
  text: string,
  age = 40,
  conversation = thread,
  opts: { status?: string; done?: boolean; note?: boolean } = {},
) {
  const id = randomUUID(),
    status = opts.status ?? "complete";
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,family_display_question,
    status,session_id,answer,family_display_answer,context_revision,created_at,memory_done,voice_note)
    VALUES($1,$2,$3,$4,$4,$5,$6,CASE WHEN $5='complete' THEN 'Nice idea.' END,
      CASE WHEN $5='complete' THEN 'Nice idea.' END,0,clock_timestamp()-make_interval(secs=>$7),$8,$9)`,
    [
      id,
      profile,
      conversation,
      text,
      status,
      directTurnScope(profile),
      age,
      opts.done ?? false,
      opts.note ?? false,
    ],
  );
  return id;
}

async function explicit(text: string, operation: "save" | "remove", target?: string) {
  const id = await message(text, 0, thread, { status: "running" });
  const reply = await applyFamilyDecision(
    { id, profileId: profile, sessionId: directTurnScope(profile) },
    "answer",
    { kind: "memory", operation, ...(target && { replaces: target }) },
  );
  assert.equal(reply.status, 200);
  return id;
}
const receipt = async (id: string) =>
  (await get("SELECT answer FROM turns WHERE id=$1", [id])).answer as string;
const advance = async () => {
  // advance beyond the synthetic setting cutoff without sleeping
  await owner.query(
    "UPDATE profiles SET automatic_memory_after=now()-interval '1 day',memory_edited_at=now()-interval '1 day' WHERE id=$1",
    [profile],
  );
};
function proposal(text: string, quote: string, message = 1, operation = "add", target?: number) {
  return {
    operation,
    text,
    topic: text === team ? "interests" : "people",
    terms: text === team ? "Seals baseball team" : "Rowan spouse partner",
    evidence: [{ message, quote }],
    ...(target && { target }),
  };
}
async function simulated(
  extract: (input: MemoryInput) => unknown,
  review?: (input: MemoryInput) => Promise<void>,
) {
  let failed: unknown;
  const result = await processMemory(signal, {
    extractMemory: async (_p, _m, input) => {
      try {
        return extract(input);
      } catch (e) {
        failed = e;
        throw e;
      }
    },
    reviewMemory: async (_p, _m, input, changes) => {
      try {
        await review?.(input);
        return changes;
      } catch (e) {
        failed = e;
        throw e;
      }
    },
  });
  if (failed) throw failed;
  return result;
}
const learn = (text: string, quote: string, review?: () => Promise<void>) =>
  simulated(
    (input) => ({
      changes: [proposal(text, quote, input.messages.length)],
    }),
    review,
  );
const info = (id: string) =>
  get("SELECT memory_attempt,memory_done,memory_due,memory_request FROM turns WHERE id=$1", [id]);
const releaseLease = async (id: string) => {
  await owner.query("UPDATE turns SET memory_due=now()-interval '1 second' WHERE id=$1", [id]);
};
const cycle = async () => {
  await owner.query("UPDATE turns SET memory_done=true WHERE profile_id=$1 AND memory_request IS NULL", [
    profile,
  ]);
};
let fetches = 0,
  mode: "approve" | "decline" | "outage" | "denied" = "approve";
globalThis.fetch = async (url, init) => {
  try {
    fetches++;
    assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
    const payload = JSON.parse(String(init?.body));
    const data = JSON.parse(payload.messages[1].content);
    const review = !!data.proposals;
    assert.equal(payload.model, modelJobs[review ? "memoryReview" : "memory"].initial);
    assert.equal(payload.tools, undefined);
    assert.equal(payload.response_format.type, "json_object");
    assert.doesNotMatch(JSON.stringify(data), /private fixture|hidden fixture|another profile|Nice idea/);
    if (review && mode === "denied") return new Response(null, { status: 403 });
    if (review && mode === "outage") return new Response(null, { status: 429 });
    const value = review
      ? { approved: mode === "approve" ? [1] : [], profileIndependent: [1] }
      : { changes: [proposal(spouse, "my wife Rowan", data.member.length)] };
    return Response.json({
      model: payload.model,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }],
    });
  } catch (error) {
    console.error(error);
    throw error;
  }
};
try {
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    principal.user,
  ]);
  const original = await get(
    "SELECT memory_enabled,auto_memory_enabled,allow_auto_memory FROM profiles WHERE id=$1",
    [profile],
  );
  assert.deepEqual(original, { memory_enabled: true, auto_memory_enabled: false, allow_auto_memory: true });
  assert.equal((await db.query("SELECT * FROM sammy_member_statements")).rowCount, 0);
  assert.equal((await get("SELECT current_user")).current_user, process.env.SAMMY_TEST_DB_OWNER);
  assert.notEqual(
    (await db.query("SELECT current_user")).rows[0].current_user,
    process.env.SAMMY_TEST_DB_OWNER,
  );
  await owner.query(
    "INSERT INTO family_memories(profile_id,text,source) VALUES($1,'another profile','explicit')",
    [b.profile],
  );

  // Old, hidden, cancelled, incomplete, private and unapproved sources cannot
  // provide a claim or even appear as model context.
  await message("Original message before launch.", 7200);
  assert.equal(await run(), undefined);
  assert.equal((await history("launch"))[0].text, "Original message before launch.");
  await advance();
  await cycle();
  const hidden = await message("hidden fixture blocked");
  const withdrawn = await message("hidden fixture withdrawn");
  const google = await message("private fixture");
  await message("hidden fixture cancelled", 50, thread, { status: "cancelled" });
  await owner.query(
    "UPDATE turns SET family_display_question='Message hidden by family controls.' WHERE id=$1",
    [hidden],
  );
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [withdrawn]);
  await owner.query("UPDATE turns SET private_google=true WHERE id=$1", [google]);
  const prior = await message("My wife's name is a short one.", 80, thread, { done: true });
  const id = await message("I made a picture for my wife Rowan.");
  const fresh = await message("Can you make that print in blue?", 0);
  assert.equal(await run(), undefined, "wait for the speaker to pause");
  assert.equal(fetches, 0);
  await owner.query("UPDATE turns SET memory_done=true WHERE id=$1", [fresh]);
  process.env.SAMMY_AUTO_MEMORY = "off";
  assert.equal(await run(), undefined);
  delete process.env.SAMMY_AUTO_MEMORY;
  assert.equal(await run(), 1);
  assert.equal(fetches, 2);
  const [first] = await facts();
  assert.equal(first.text, spouse);
  assert.equal(first.source, "automatic");
  assert.equal(first.profile_independent, true);
  assert.deepEqual(first.evidence, [{ kind: "turn", id }]);
  assert.equal(
    (await memoryOrigins(read, profile, first.id, 1))[0].text,
    "I made a picture for my wife Rowan.",
  );
  assert.equal((await memoryOrigins(read, profile, first.id, 2)).length, 0);
  assert.equal(await run(), undefined);
  assert.equal((await memory("partner"))[0].id, first.id);
  assert.deepEqual(await history("fixture"), []);
  assert.equal((await memoryOverview(profile, principal.user)).length, 1);
  assert.equal((await memoryOverview(profile, b.user)).length, 0);
  assert.equal((await memoryOverview(b.profile, user)).length, 0);
  assert.equal((await memoryPage(profile, b.user, "", "", "", 0)).items.length, 0);
  assert.deepEqual(await memoryOrigins(scopedDb(profile, b.user), profile, first.id, 1), []);
  assert.equal(
    (
      await scopedDb(b.profile, b.user).query("SELECT FROM sammy_member_statements WHERE profile_id=$1", [
        profile,
      ])
    ).rowCount,
    0,
  );
  await assert.rejects(
    transaction((c) => lockProfile(c, b.user, profile)),
    /Profile unavailable/,
  );
  await assert.rejects(memoryPage(profile, user, "", "unknown", "", 0));
  await assert.rejects(memoryPage(profile, user, "", "", "", -1));
  console.log(
    "Passed defaults, idle window, two separate provider decisions, source eligibility, auth and RLS.",
  );

  // A second claimant cannot review the same message while the lease is live.
  // A worker killed after extraction loses the write if a successor wins.
  const repeated = await message("Another birthday card for my wife Rowan.");
  assert.equal(
    await simulated(
      (input) => ({ changes: [proposal(spouse, "my wife Rowan", input.messages.length, "reinforce", 1)] }),
      async () => {
        assert.equal(await run(), undefined);
      },
    ),
    1,
  );
  assert.equal((await facts()).length, 1);
  assert.equal((await info(repeated)).memory_done, true);
  const orphan = await message(team);
  assert.equal(
    await learn(team, team, async () => {
      await releaseLease(orphan);
      assert.equal(await learn(team, team), 1);
    }),
    0,
  );
  assert.equal((await facts()).length, 2);
  assert.equal((await info(orphan)).memory_attempt, 2);
  assert.equal((await memory("baseball"))[0].text, team);
  const active = await message("Keep working on the maze.", 1, thread, { status: "running" });
  const before = await deviceContext(a.hash);
  const teamId = (await memory("baseball"))[0].id;
  const stale = await message("I really like the Seals.", 30);
  assert.equal(
    await learn("I enjoy Seals baseball.", team, async () => {
      assert.equal(await manage(teamId, 1), true);
    }),
    0,
  );
  await releaseLease(stale);
  assert.equal(await run(), undefined);
  assert.equal((await get("SELECT status FROM turns WHERE id=$1", [active])).status, "running");
  assert.equal((await get("SELECT context_revision FROM profiles WHERE id=$1", [profile])).context_revision, 0);
  assert.equal((await facts()).length, 1);
  assert.deepEqual(await memory("Seals"), []);
  const after = await deviceContext(a.hash, undefined, before);
  const delta = deviceContextChange(before, after);
  assert.equal(delta.reset, false);
  assert.match(delta.updates!.join(" "), /removedMemory/);
  assert.ok(!JSON.parse(after).facts.some((f: { id: string }) => f.id === teamId));
  assert.equal((await history("Seals"))[0].text, team);
  assert.equal(
    (await scope((c) => readRecall(c, profile, turn, { record: "member", id: orphan })))?.text,
    team,
  );
  await owner.query("UPDATE turns SET status='cancelled' WHERE id=$1", [active]);
  await cycle();
  await advance();
  const correction = await message("It's spelled Rohan.");
  assert.equal(
    await simulated((input) => ({
      changes: [proposal("My wife is Rohan.", "spelled Rohan", input.messages.length, "replace", 1)],
    })),
    1,
  );
  assert.equal((await facts())[0].id, first.id);
  assert.equal((await facts())[0].version, 2);
  assert.equal(await manage(first.id, 2, "My wife is Rohan."), true);
  assert.equal((await facts())[0].source, "automatic");
  assert.equal((await facts())[0].version, 2);
  assert.equal(await manage(first.id, 1), false);
  assert.equal(await manage(first.id, 2, "My spouse is Rohan."), true);
  assert.equal((await facts())[0].source, "edited");
  assert.equal((await facts())[0].profile_independent, false);
  assert.deepEqual((await facts())[0].evidence, []);
  assert.equal((await info(correction)).memory_done, true);
  console.log(
    "Passed concurrent claims, lease loss, consolidation, versioned edits and removal without cancelling work or losing history.",
  );

  // Immediate requests have a truthful provisional response even if the
  // reviewer has stopped. A correction always targets the observed version.
  const blocked = await applyFamilyDecision(
    { id: randomUUID(), profileId: profile, sessionId: "fixture" },
    "project_tool",
    { kind: "memory", text: "Helper guess." },
  );
  assert.equal(blocked.status, 400);
  const requested = await explicit("Please remember that my wife is called Ro.", "save", first.id);
  assert.match(await receipt(requested), /check/);
  assert.doesNotMatch(await receipt(requested), /I’ll remember/);
  assert.equal((await info(requested)).memory_request.version, 3);
  assert.equal(
    await simulated(
      (input) => ({
        changes: [proposal("My wife is Ro.", "wife is called Ro", input.messages.length, "replace", 1)],
      }),
      async () => {
        assert.match(await receipt(requested), /check/);
      },
    ),
    1,
  );
  assert.match(await receipt(requested), /I’ll remember/);
  assert.equal((await facts())[0].source, "explicit");
  assert.equal((await facts())[0].profile_independent, true);
  const ambiguous = await explicit("Forget that.", "remove");
  assert.match(await receipt(ambiguous), /Which/);
  const wrong = await explicit(
    "Forget somebody else's fact.",
    "remove",
    (await get("SELECT id FROM family_memories WHERE profile_id=$1", [b.profile])).id,
  );
  assert.match(await receipt(wrong), /Which/);
  const remove = await explicit("Please remove the memory that my wife is Ro.", "remove", first.id);
  process.env.SAMMY_AUTO_MEMORY = "off";
  assert.equal(
    await simulated((input) => ({
      changes: [proposal("My wife is Ro.", "remove the memory", input.messages.length, "remove", 1)],
    })),
    1,
  );
  delete process.env.SAMMY_AUTO_MEMORY;
  assert.match(await receipt(remove), /removed that from memory/);
  assert.equal((await facts()).length, 0);
  assert.equal(
    (await history("Rowan")).some((hit) => hit.id === id),
    true,
  );
  assert.equal((await info(remove)).memory_request, null);
  const attempted = await explicit("Please remember my wife Rowan.", "save");
  mode = "decline";
  const n = fetches;
  assert.equal(await run(), 0);
  assert.equal(fetches - n, 2);
  assert.match(await receipt(attempted), /couldn’t/);
  assert.equal(await run(), undefined);
  mode = "denied";
  const denied = await explicit("Remember my wife Rowan.", "save");
  assert.equal(await run(), 0);
  assert.match(await receipt(denied), /couldn’t/);
  assert.equal((await info(denied)).memory_done, true);
  assert.equal((await info(denied)).memory_attempt, 1);
  assert.equal(await run(), undefined);
  mode = "outage";
  const noReview = await explicit("Remember my wife Rowan.", "save");
  for (let i = 1; i <= 3; i++) {
    assert.equal(await run(), 0);
    const state = await info(noReview);
    assert.equal(state.memory_attempt, i);
    assert.equal(state.memory_done, i === 3);
    assert.equal(await run(), undefined);
    if (i < 3) await releaseLease(noReview);
  }
  assert.equal((await facts()).length, 0);
  assert.match(await receipt(noReview), /couldn’t/);
  mode = "approve";
  console.log(
    "Passed explicit confirmations, ambiguous removals, rejection and three bounded attempts after simulated 429s.",
  );
  await cycle();
  await advance();
  await message("I made a card for my wife Rowan.");
  assert.equal(
    await learn(spouse, "my wife Rowan", async () => {
      await scopedDb(profile, principal.user).query("UPDATE profiles SET allow_auto_memory=false WHERE id=$1", [
        profile,
      ]);
      await scopedDb(profile, principal.user).query("UPDATE profiles SET allow_auto_memory=true WHERE id=$1", [
        profile,
      ]);
    }),
    0,
  );
  assert.equal(await run(), undefined);
  await scopedDb(profile, principal.user).query("UPDATE profiles SET allow_auto_memory=false WHERE id=$1", [
    profile,
  ]);
  await message("I made a card for my wife Rowan.", 0);
  assert.equal(await run(), undefined);
  const deliberate = await explicit("Please save my wife Rowan.", "save");
  assert.equal(await run(), 1);
  assert.match(await receipt(deliberate), /I’ll remember/);
  assert.equal(await manage((await facts())[0].id, 1), true);
  const directOnly = await explicit("Please remember that I really like the Seals.", "save");
  const veto = "Actually, don't save the team.";
  assert.equal(
    await learn(team, "I really like the Seals", async () => {
      await message(veto, 0);
    }),
    0,
  );
  await releaseLease(directOnly);
  assert.equal(
    await simulated((input) => {
      assert.deepEqual(input.following, [veto]);
      assert.equal(input.request?.operation, "save");
      assert.ok(!input.messages.some((m) => m.body === veto));
      return { changes: [] };
    }),
    0,
  );
  assert.match(await receipt(directOnly), /couldn’t/);
  assert.deepEqual(await facts(), []);
  assert.equal(await run(), undefined, "The veto cannot start an automatic learning job");
  await scopedDb(profile, principal.user).query("UPDATE profiles SET allow_auto_memory=true WHERE id=$1", [
    profile,
  ]);
  assert.equal(await run(), undefined);
  await cycle();
  await advance();
  const late = await message("A hat for my wife Rowan.");
  assert.equal(
    await learn(spouse, "my wife Rowan", async () => {
      await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [late]);
    }),
    0,
  );
  assert.equal((await facts()).length, 0);
  assert.equal(await scope((c) => readRecall(c, profile, turn, { record: "member", id: late })), undefined);
  const searchId = await message("Which team had I said I liked?", 40, thread, { status: "running" });
  const lookupReply = await applyFamilyDecision(
    { id: searchId, profileId: profile, sessionId: directTurnScope(profile) },
    "research",
    { kind: "recall_search", scope: "history", query: "Seals" },
  );
  assert.equal(lookupReply.status, 200);
  assert.ok((await lookupReply.json()).recall.some((item: { id: string }) => item.id === orphan));
  // Model output alone cannot turn a historical lookup back into a save.
  const attemptedRestore = await applyFamilyDecision(
    { id: searchId, profileId: profile, sessionId: directTurnScope(profile) },
    "answer",
    { kind: "memory", operation: "save" },
  );
  assert.equal(attemptedRestore.status, 200);
  assert.equal((await info(searchId)).memory_request, null);
  assert.match(await receipt(searchId), /didn’t save/);
  assert.deepEqual(await memory("Seals"), []);
  assert.equal((await get("SELECT memory_excluded FROM turns WHERE id=$1", [searchId])).memory_excluded, true);
  assert.equal(await run(), undefined);
  const lookup = await message("Who did I say I liked?", 40);
  assert.equal(await simulated(() => ({ changes: [proposal(team, team, 1)] })), 0);
  assert.equal((await info(lookup)).memory_done, true);
  await cycle();
  const note = await message("My dog is called Moss.", 40, thread, { note: true });
  assert.equal(
    await simulated((input) => {
      assert.equal(input.messages.at(-1)?.spoken, true);
      return { changes: [proposal("My dog is Moss.", "dog is called Moss", input.messages.length)] };
    }),
    1,
  );
  const pet = (await facts())[0];
  assert.equal((await memoryOrigins(read, profile, pet.id, 1))[0].voice_note, true);
  assert.equal((await info(note)).memory_done, true);
  console.log(
    "Passed off/on cutoffs, deliberate save when automatic learning is off, late withdrawal, lookup and voice note.",
  );
  // A checkpoint must consult later messages for vetoes, including a last
  // message too recent to be part of the five-statement extraction batch.
  await cycle();
  await advance();
  for (let i = 0; i < 5; i++) await message("Another drawing for my wife Rowan.", 150 - i);
  await message("Don't keep details from this conversation.", 0);
  assert.equal(
    await simulated((input) => {
      assert.equal(input.messages.filter((m) => m.fresh).length, 5);
      assert.equal(input.following?.at(-1), "Don't keep details from this conversation.");
      assert.ok(input.following!.length <= 4);
      return { changes: [] };
    }),
    0,
  );
  await cycle();
  // An instruction can be retracted while its review is running. Even if
  // another worker has already processed the retraction, it must still be
  // visible to the next reviewer and must never become supporting evidence.
  const retract = "Actually, don't save that.";
  const retracted = await explicit("Please remember that I really like the Seals.", "save");
  assert.equal(
    await learn(team, "I really like the Seals", async () => {
      await message(retract, 0, thread, { done: true });
    }),
    0,
  );
  assert.match(await receipt(retracted), /check that memory/);
  assert.deepEqual(await memory("Seals"), []);
  await releaseLease(retracted);
  assert.equal(
    await simulated((input) => {
      assert.equal(input.request?.operation, "save");
      assert.deepEqual(input.following, [retract]);
      assert.ok(!input.messages.some((message) => message.body === retract));
      return { changes: [] };
    }),
    0,
  );
  assert.match(await receipt(retracted), /couldn’t/);
  assert.deepEqual(await memory("Seals"), []);
  const delayed = await message("I really like the Seals.", 2400);
  await message("I've changed my mind. I like the Otters instead.", 2300, thread, { done: true });
  await simulated((input) => {
    assert.equal(input.messages.at(-1)?.id, delayed);
    assert.deepEqual(input.following, ["I've changed my mind. I like the Otters instead."]);
    return { changes: [] };
  });
  assert.equal((await info(delayed)).memory_done, true);
  console.log("Passed withdrawal during explicit review and newer, already processed corrections.");
  const toggled = await message("For my wife Rowan.");
  assert.equal(
    await learn(spouse, "my wife Rowan", async () => {
      await scopedDb(profile, principal.user).query("UPDATE profiles SET memory_enabled=false WHERE id=$1", [
        profile,
      ]);
      await scopedDb(profile, principal.user).query("UPDATE profiles SET memory_enabled=true WHERE id=$1", [
        profile,
      ]);
    }),
    0,
  );
  assert.equal((await info(toggled)).memory_attempt, 1);
  await releaseLease(toggled);
  assert.equal(await run(), undefined);
  assert.equal((await facts()).length, 1);
  await cycle();
  await advance();
  const automatic = await message("For my wife Rowan.");
  assert.equal(await learn(spouse, "my wife Rowan"), 1);
  const confirmed = (await memory("Rowan")).find((item) => item.text === spouse)!;
  assert.ok(confirmed);
  assert.ok((await info(automatic)).memory_done);
  const repeat = await explicit("Please save my wife Rowan.", "save");
  assert.equal(await run(), 1);
  assert.match(await receipt(repeat), /I’ll remember/);
  const matches = (await facts()).filter((row) => row.text === spouse);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, confirmed.id);
  assert.equal(matches[0].source, "explicit");
  assert.equal(await manage(confirmed.id, 2), true);
  await advance();
  console.log("Passed later exclusion, master switch and repeated explicit confirmation.");
  // Test complete, partial, pending, delegated and withdrawn speech through
  // the same member-visible view used by history and the worker.
  const call = randomUUID();
  await startDeviceCall(a.hash, call);
  async function exchange(text: string, age: number, reply = "complete", state = "complete") {
    const msg = randomUUID(),
      answer = randomUUID();
    await owner.query(
      `INSERT INTO device_call_messages(id,call_id,role,body,state,member_display,created_at)
      VALUES($1,$2,'user',$3,$4,$3,now()-make_interval(secs=>$5)),
            ($6,$2,'assistant','A model guess',$7,NULL,now()-make_interval(secs=>$5)+interval '1 second')`,
      [msg, call, text, state, age, answer, reply],
    );
    return { msg, answer };
  }
  await exchange("hidden fixture response interrupted", 100, "interrupted");
  await exchange("hidden fixture interrupted member", 90, "complete", "interrupted");
  await exchange("hidden fixture withdrawn", 80, "withdrawn");
  await exchange("hidden fixture streaming", 70, "streaming");
  const pending = await exchange("hidden fixture pending", 60);
  await owner.query("UPDATE device_call_messages SET member_display=NULL WHERE id=$1", [pending.msg]);
  const live = await exchange("My sister is Ada.", 50);
  const delegated = await exchange("My brother is Finn.", 30);
  const duplicate = await message("My brother is Finn.", 29);
  const attempt = await get(
    `INSERT INTO voice_attempts(id,client_turn_id,binding_id,context_revision,state,deadline,call_message_id)
    VALUES($4,$1,$2,0,'dispatched',now()+interval '1 minute',$3) RETURNING id`,
    [randomUUID(), a.binding, delegated.msg, duplicate],
  );
  await owner.query("UPDATE turns SET voice_attempt_id=$2 WHERE id=$1", [duplicate, attempt.id]);
  assert.equal(
    await simulated((input) => {
      const fresh = input.messages.filter((m) => m.fresh);
      assert.deepEqual(
        fresh.map((m) => m.id),
        [live.msg, delegated.msg],
      );
      assert.ok(fresh.every((m) => m.spoken));
      assert.doesNotMatch(JSON.stringify(input), /hidden fixture|model guess/);
      return { changes: fresh.map((m) => proposal(m.body, m.body, input.messages.indexOf(m) + 1)) };
    }),
    2,
  );
  assert.equal(await run(), undefined);
  assert.equal((await history("Finn")).length, 1);
  assert.equal((await history("Ada"))[0].kind, "speech");
  const sister = (await memory("Ada"))[0];
  assert.equal((await memoryOrigins(read, profile, sister.id, 1))[0].kind, "speech");
  await owner.query("UPDATE device_call_messages SET state='withdrawn' WHERE id=$1", [live.answer]);
  await owner.query("UPDATE turns SET private_google=true WHERE id=$1", [duplicate]);
  assert.deepEqual(await memoryOrigins(read, profile, sister.id, 1), []);
  assert.deepEqual(await history("Ada Finn fixture"), []);
  assert.equal(
    await scope((c) => readRecall(c, profile, turn, { record: "speech", id: delegated.msg })),
    undefined,
  );
  await endDeviceCall(a.hash, call, "done");
  console.log(
    "Passed direct and delegated speech deduplication, pending and interrupted transcripts, and reopening source checks.",
  );

  const exact = await message("I really like the Chicago Cubs.", 130, thread, { done: true });
  const baseball = await scope((c) =>
    searchRecall(c, profile, turn, {
      scope: "history",
      query: "favorite baseball team",
      alternatives: "cheer support enjoy like Cubs",
    }),
  );
  assert.ok(baseball.some((row) => row.id === exact));
  assert.deepEqual(await memory("Cubs"), []);
  const older = await message("I really like the Seals.", 100, thread, { done: true });
  await owner.query("UPDATE turns SET context_revision=5 WHERE id=$1", [older]);
  assert.ok((await history("Seals")).some((row) => row.id === older));
  await owner.query(
    `INSERT INTO family_items(profile_id,kind,title,body,origin,status)
    VALUES($1,'note','Baseball','The Seals play by the sea.','generated','ready')`,
    [profile],
  );
  const saved = (await scope((c) => searchRecall(c, profile, turn, { scope: "saved", query: "Seals" })))[0];
  assert.equal(
    (await scope((c) => readRecall(c, profile, turn, { record: "saved", id: saved.id })))?.text,
    "The Seals play by the sea.",
  );
  assert.deepEqual(await memory("Seals"), []);
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,topic,source)
      SELECT $1,'Hobby '||i,'interests','automatic' FROM generate_series(1,500) i`,
    [profile],
  );
  const overview = await memoryOverview(profile, user);
  assert.ok(overview.length <= 8);
  for (const topic of new Set(overview.map((item) => item.topic)))
    assert.ok(overview.filter((item) => item.topic === topic).length <= 2);
  const page1 = await memoryPage(profile, user, "Hobby", "interests", "automatic", 0);
  const page2 = await memoryPage(profile, user, "Hobby", "interests", "automatic", 1);
  assert.equal(page1.more, true);
  assert.equal(new Set([...page1.items, ...page2.items].map((x) => x.id)).size, 24);
  assert.equal((await memoryPage(profile, user, "Hobby 372", "interests", "automatic", 0)).items.length, 1);
  assert.equal((await memoryPage(profile, user, "Hobby 372", "interests", "edited", 0)).items.length, 0);
  const context = await scope((c) => memoryContext(c, profile, "What is my sister's name?"));
  assert.ok(context.length <= 18 && context.some((x) => x.text.includes("Ada")));
  const callData = JSON.parse(await deviceContext(a.hash));
  assert.ok(
    callData.facts.length <= 16 && callData.facts.some((x: { text: string }) => x.text.includes("Moss")),
  );
  assert.doesNotMatch(await deviceContext(b.hash), /Moss|Ada|Hobby/);
  assert.equal((await scopedDb(b.profile, b.user).query("SELECT * FROM family_memories")).rowCount, 1);
  assert.ok((await info(prior)).memory_done);
  console.log(
    "Passed older chats and Saved notes, 500 distractors, paging, bounded web and call context, and cross-profile isolation.",
  );
  // A pending operation has the exact target version seen by the broker.
  // A later Settings edit or removal must always win, even after a retry.
  const rival = await get(
    "INSERT INTO family_memories(profile_id,text,topic,source) VALUES($1,'My cat is Pepper.','people','explicit') RETURNING id",
    [profile],
  );
  for (const operation of ["save", "remove"] as const) {
    const edit = operation === "save";
    const turnId = await explicit(
      edit ? "Please correct my cat's name to Pippa." : "Forget my cat’s name.",
      operation,
      rival.id,
    );
    const version = edit ? 1 : 2;
    assert.equal((await info(turnId)).memory_request.version, version);
    assert.equal(
      await simulated(
        (input) => ({
          changes: [
            proposal(
              edit ? "My cat is Pippa." : "My cat is Piper.",
              edit ? "Pippa" : "Forget",
              input.messages.length,
              edit ? "replace" : "remove",
              input.facts.findIndex((f) => f.id === rival.id) + 1,
            ),
          ],
        }),
        async () => {
          assert.equal(await manage(rival.id, version, edit ? "My cat is Piper." : undefined), true);
        },
      ),
      0,
    );
    assert.match(await receipt(turnId), /check that memory/);
    await owner.query("UPDATE turns SET created_at=now()-interval '3 minutes',memory_due=now() WHERE id=$1", [
      turnId,
    ]);
    const calls: number = fetches;
    assert.equal(await run(), 0);
    assert.equal(fetches, calls, "an invalidated target cannot be sent back for approval");
    assert.match(await receipt(turnId), /couldn’t/);
    const item = await get("SELECT text FROM family_memories WHERE id=$1", [rival.id]);
    assert.equal(item?.text, edit ? "My cat is Piper." : undefined);
  }
  console.log("Passed newer Settings changes winning over delayed chat corrections and removals.");
} finally {
  await close();
}
