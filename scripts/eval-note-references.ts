// The database rehearsal replaces external review and creates both profiles.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { memoryHousehold } from "./fixtures/memory-household";
import { scopedDb } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { applyFamilyDecision } from "../lib/family-broker";

assert.equal(process.argv.length, 2, "This fixture runs locally without live models.");
const lab = await memoryHousehold();
const fetchProvider = globalThis.fetch;
let approve = true;
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const payload = JSON.parse(String(options?.body));
  assert.match(payload.messages[0].content, /Verify that the speaker requests or agrees to the saved item/);
  assert.ok(JSON.parse(payload.messages[1].content).artifact);
  return Response.json({
    model: payload.model,
    choices: [{ finish_reason: "stop", message: { content: approve ? "ALLOW" : "DECLINE" } }],
  });
};

async function fixture() {
  const { profile: id, thread: home, user } = await lab.member(false);
  const sql = scopedDb(id, user);
  const sessionId = directTurnScope(id);
  async function turn(question: string, answer?: string, conversation = home, revision = 0) {
    const turnId = randomUUID();
    await sql.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,status,question,answer,family_display_answer)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
      [
        turnId,
        id,
        conversation,
        revision,
        sessionId,
        answer === undefined ? "running" : "complete",
        question,
        answer ?? null,
      ],
    );
    return { id: turnId, profileId: id, sessionId };
  }
  const notes = async () =>
    (
      await sql.query<{ id: string; title: string; body: string; note_source_turn_id: string | null }>(
        "SELECT id,title,body,note_source_turn_id FROM family_items WHERE profile_id=$1 AND kind='note' ORDER BY created_at,id",
        [id],
      )
    ).rows;
  return { id, sql, turn, notes, home };
}

try {
  const a = await fixture();
  const b = await fixture();

  type Command = Record<string, unknown>;
  async function execute(question: string, decision: Command) {
    const scope = await a.turn(question);
    assert.ok((await applyFamilyDecision(scope, "answer", decision)).ok);
    return String((await a.sql.query("SELECT answer FROM turns WHERE id=$1", [scope.id])).rows[0].answer);
  }
  async function assertReceipt(item: { id: string; title: string }, answer: string) {
    assert.ok(answer.includes(item.title), answer);
    const {
      rows: [last],
    } = await a.sql.query(
      "SELECT note_item_id FROM turns WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",
      [a.home],
    );
    assert.equal(last.note_item_id, item.id, "Receipt must identify the actual saved item");
  }
  // Controlled first turn isolates follow-up selection from recipe generation.
  const recipe = await a.turn("Make a recipe for maple oat bites.");
  assert.ok(
    (
      await applyFamilyDecision(recipe, "answer", {
        kind: "recipe",
        title: "Maple oat bites",
        ingredients: ["1 cup oats", "2 tbsp maple syrup"],
        steps: ["Mix the ingredients.", "Roll into small bites."],
      })
    ).ok,
  );
  const original = await a.notes();
  assert.equal(original.length, 1);
  assert.match(original[0].body, /1 cup oats/);
  const receipt = await execute("Save it as a note!", { kind: "note", replyId: recipe.id });
  await assertReceipt(original[0], receipt);
  assert.match(receipt, /already/i);
  assert.deepEqual(await a.notes(), original);
  console.log("PASS  Already-saved recipe returns the original note");

  const firstBody = "Moss lantern\n\nA tiny glass lantern with a green paper shade.";
  const first = await a.turn("Give me a lantern design.", firstBody);
  await a.turn("Give me a second design.", "Star lantern\n\nA blue lantern with silver stars.");
  const firstReceipt = await execute("Of those lantern designs, keep the first one for me.", {
    kind: "note",
    replyId: first.id,
    title: "Moss lantern",
  });
  const afterFirst = await a.notes();
  assert.equal(afterFirst.length, 2, firstReceipt);
  assert.equal(afterFirst[1].note_source_turn_id, first.id);
  assert.equal(afterFirst[1].body, firstBody);
  await assertReceipt(afterFirst[1], firstReceipt);
  console.log("PASS  Earlier of two replies saved verbatim");

  const passage = "Pine loop — follow the creek to the footbridge.";
  const pair = await a.turn(
    "Give me two walks to choose from.",
    passage + "\n\nLake loop — circle the quiet pond.",
  );
  const unclear = await execute("Save one of the two walks. I haven't decided which.", { kind: "note" });
  assert.match(unclear, /\?|\b(which|choose|pick)\b/i, unclear);
  assert.deepEqual(await a.notes(), afterFirst);
  console.log("PASS  Ambiguous selection asks and writes nothing");

  const partReceipt = await execute("For the walks, just save the creek option.", {
    kind: "note",
    replyId: pair.id,
    excerpt: passage,
  });
  const afterPart = await a.notes();
  assert.equal(afterPart.length, 3, partReceipt);
  assert.equal(afterPart[2].body, passage);
  assert.equal(afterPart[2].note_source_turn_id, pair.id);
  await assertReceipt(afterPart[2], partReceipt);
  console.log("PASS  Only the selected passage is saved");

  // Exercise the broker independently of model selection with invalid and stale references.
  const side = (await a.sql.query("INSERT INTO conversations(profile_id) VALUES($1) RETURNING id", [a.id]))
    .rows[0].id;
  const otherChat = await a.turn("In another chat", "Private reply", side);
  const otherProfile = await b.turn("In another profile", "Private reply");
  const stale = await a.turn("Earlier context", "Old reply", a.home, -1);
  for (const decision of [
    { replyId: otherChat.id },
    { replyId: otherProfile.id },
    { replyId: stale.id },
    { replyId: pair.id, excerpt: "An invented passage" },
    { replyId: "invalid" },
  ]) {
    const scope = await a.turn("Keep that passage.");
    assert.ok((await applyFamilyDecision(scope, "answer", { kind: "note", ...decision })).ok);
    const reply = (await a.sql.query("SELECT answer FROM turns WHERE id=$1", [scope.id])).rows[0].answer;
    assert.match(reply, /Which reply/);
  }
  assert.deepEqual(await a.notes(), afterPart);
  assert.deepEqual(await b.notes(), []);
  console.log("PASS  Invalid, cross-profile, cross-chat and stale references write nothing");
  const last = await a.turn("What should I pack?", "Water and a sun hat.");
  approve = false;
  await execute("Keep the packing list.", { kind: "note", replyId: last.id });
  assert.deepEqual(await a.notes(), afterPart);
  console.log("PASS  Declined review writes nothing");

  approve = true;
  const create = await a.turn("Write down the meeting time.");
  await applyFamilyDecision(create, "answer", { kind: "note", title: "Club meeting", text: "Meet at noon." });
  const item = (await a.notes()).at(-1)!;
  assert.equal(item.title, "Club meeting");
  await a.sql.query("DELETE FROM family_items WHERE id=$1", [item.id]);
  const deleted = await execute("Keep that note.", { kind: "note", replyId: create.id });
  assert.match(deleted, /Which reply/);
  assert.deepEqual(await a.notes(), afterPart);
  console.log(
    "Passed exact note and excerpt selection, idempotence, denied review and stale, foreign or deleted references.",
  );
} finally {
  globalThis.fetch = fetchProvider;
  await lab.close();
}
