// Small, disposable PostgreSQL fixture. The broker and memory worker are real.
// The reviewer declines only when it can see the fictional member's veto.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { directTurnScope } from "../lib/agent-binding";
import type { MemoryInput } from "../lib/automatic-memory";
import { scopedDb } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { processMemory } from "../lib/memory-worker";
import { memoryHousehold } from "./fixtures/memory-household";

const { member, owner, close } = await memoryHousehold();
const request = "Remember that my favorite snack is popcorn.";
const popcorn = "My favorite snack is popcorn.";
const original = "My favorite snack is mango.";
const withdraw = "Actually, don't save that.";
const correction = "Wait, I meant pretzels instead.";
const chatter = ["Tell me a joke.", "How big is Jupiter?"];

async function check(
  timing: "delayed" | "during review" | "deferred" | "interrupted",
  automatic: boolean,
  later: string[],
  veto?: string,
) {
  const { profile, thread, user } = await member(automatic);
  const db = scopedDb(profile, user);
  const id = randomUUID(),
    sessionId = directTurnScope(profile);
  await owner.query("UPDATE profiles SET automatic_memory_after=now()-interval '1 day' WHERE id=$1", [profile]);
  const replaces = veto === correction ? randomUUID() : undefined;
  if (replaces)
    await owner.query(
      "INSERT INTO family_memories(id,profile_id,text,topic,source) VALUES($1,$2,$3,'interests','explicit')",
      [replaces, profile, original],
    );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,status,context_revision,created_at)
     VALUES($1,$2,$3,$4,$5,$5,'running',0,now()-interval '5 minutes')`,
    [id, profile, thread, sessionId, request],
  );
  const result = await applyFamilyDecision({ id, profileId: profile, sessionId }, "answer", {
    kind: "memory",
    operation: "save",
    ...(replaces && { replaces }),
  });
  assert.equal(result.status, 200);
  const state = async () => ({
    facts: (await db.query("SELECT text,version FROM family_memories")).rows,
    ...(
      await db.query<{ receipt: string; pending: boolean; done: boolean; outcomes: unknown[] }>(
        `SELECT family_display_answer AS receipt,memory_request IS NOT NULL AS pending,
        memory_done AS done,tool_outcomes AS outcomes FROM turns WHERE id=$1`,
        [id],
      )
    ).rows[0],
  });
  const pending = await state();
  assert.deepEqual(pending.facts, replaces ? [{ text: original, version: 1 }] : []);
  assert.ok(pending.pending && !pending.done);
  assert.match(pending.receipt, /check that memory change/);
  // Include previously processed turns as well as unprocessed ones with learning off.
  const follow = () =>
    owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,status,
       answer,family_display_answer,context_revision,created_at,memory_done)
     SELECT gen_random_uuid(),$1,$2,$3,body,body,'complete','All right.','All right.',0,
       now()-interval '4 minutes'+n*interval '10 seconds',$5 FROM unnest($4::text[]) WITH ORDINALITY AS t(body,n)`,
      [profile, thread, sessionId, later, automatic],
    );
  const reviews: MemoryInput[] = [];
  const run = (first = false) => {
    const controller = new AbortController();
    return processMemory(controller.signal, {
      extractMemory: async () => ({
        changes: [
          {
            operation: replaces ? "replace" : "add",
            ...(replaces && { target: 1 }),
            text: popcorn,
            topic: "interests",
            terms: "snack popcorn",
            evidence: [{ message: 1, quote: request }],
          },
        ],
      }),
      reviewMemory: async (_profile, _model, input, proposals) => {
        reviews.push(input);
        if (first && timing === "during review") await follow();
        if (first && timing === "deferred") throw new Error("Simulated reviewer outage");
        if (first && timing === "interrupted") controller.abort();
        return veto && input.following?.includes(veto) ? [] : proposals;
      },
    });
  };
  if (timing !== "delayed") {
    assert.equal(await run(true), timing === "interrupted" ? undefined : 0);
    assert.deepEqual(await state(), pending, "No partial write or early confirmation");
    if (timing !== "during review") await follow();
    assert.equal(await run(), undefined, "Respect the existing lease or deferral");
    await owner.query("UPDATE turns SET memory_due=now()-interval '1 second' WHERE id=$1", [id]);
  } else await follow();
  const saved = await run();
  const final = await state();
  assert.deepEqual(final.facts, veto ? pending.facts : [{ text: popcorn, version: 1 }], JSON.stringify(final));
  assert.equal(saved, veto ? 0 : 1);
  assert.ok(final.done && !final.pending);
  assert.match(final.receipt, veto ? /couldn’t make that memory change/ : /^I’ll remember that\.$/);
  assert.deepEqual(final.outcomes, [{ tool: "memory", outcome: final.receipt }]);
  assert.equal(reviews.length, timing === "delayed" ? 1 : 2);
  for (const review of reviews)
    assert.deepEqual(
      review.messages.map((m) => m.body),
      [request],
    );
  assert.deepEqual(
    reviews.at(-1)!.following,
    later.length <= 4 ? later : [...later.slice(0, 2), ...later.slice(-2)],
  );
  assert.equal(await run(), undefined);
}

try {
  for (const automatic of [true, false]) await check("delayed", automatic, [withdraw, ...chatter], withdraw);
  await check("during review", true, [withdraw, ...chatter], withdraw);
  await check("deferred", true, ["One more thing.", correction, "Moving on.", ...chatter], correction);
  await check("interrupted", false, [correction, ...chatter], correction);
  await check("delayed", true, [...chatter, "What about Saturn?", "Back to my snack.", withdraw], withdraw);
  await check("delayed", true, chatter);
  console.log("Passed delayed, in-review, deferred and interrupted requests, corrections and ordinary saves.");
} finally {
  await close();
}
