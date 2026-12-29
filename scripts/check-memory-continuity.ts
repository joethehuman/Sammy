// Exercise actual context selection with synthetic, scoped PostgreSQL rows.
// --measure also runs on the baseline. It reports misses without asserting improvements.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { memoryHousehold } from "./fixtures/memory-household";
import { transaction } from "../lib/db";
import { setProfileScope } from "../lib/db-scope";
import { deviceContext } from "../lib/device-conversation";
import { readRecall, searchRecall } from "../lib/conversation-recall";
import { familyContext, sammyDecisionInstructions } from "../lib/family-context";
import { primaryInput } from "../lib/managed-primary-context";
import { primaryMessages } from "../lib/managed-primary";
import { boundedLiveContext } from "../lib/handheld/live-startup";

const measure = process.argv.includes("--measure");
const { member, owner, close } = await memoryHousehold();
const a = await member(),
  b = await member();
type Member = typeof a;
const { profile, thread, hash } = a;
const guide = await sammyDecisionInstructions();
const other = randomUUID();
const scope = <T>(m: Member, run: (client: PoolClient) => Promise<T>) =>
  transaction(async (client) => {
    await setProfileScope(client, m.profile, m.user);
    return run(client);
  });
const question = "What was the name of my model at the solstice workshop?";
function settings(m: Member, conversation = m.thread) {
  return {
    conversation_id: conversation,
    context_revision: 0,
    is_main: conversation === m.thread,
    question,
    use_current_location: false,
    weather_default_city: null,
    memory_enabled: true,
    allow_workspace: true,
    allow_images: true,
    allow_web: true,
    voice: false,
    conversation_mode: "managed" as const,
  };
}
const web = (m: Member, conversation = m.thread) =>
  scope(m, (client) => familyContext(client, { profileId: m.profile }, settings(m, conversation)));
const recall = (m: Member, query: string, kind = "history", alternatives = "") =>
  scope(m, (client) => searchRecall(client, m.profile, settings(m), { scope: kind, query, alternatives }));
const open = (m: Member, id: string, record: string) =>
  scope(m, (client) => readRecall(client, m.profile, settings(m), { id, record }));
const size = (context: Awaited<ReturnType<typeof web>>) =>
  primaryMessages(
    primaryInput(guide, { conversation: { ...context, isMain: true }, research: [], finishResearch: false }),
  ).reduce((n, message) => n + Buffer.byteLength(message.content), 0);
const facts = ["My solstice model is called Helio.", "I like jokes with a very dry delivery."];
const bodies = [
  "Can we try another design for my model train? This time the model needs a bridge.",
  "What happens to the air when I blow across a bottle? Could I play a song?",
  "On the walk home I saw a woodpecker making holes. Does that hurt its head?",
  "Which workshop makes model wheels? I need a new model for the school workshop.",
  "How long would it take to read my favorite book before dinner?",
  "Let's make a mystery story. The detective is a mouse with a squeaky shoe.",
];
const earlier = "I left my unfinished brass sundial in the solstice workshop. Its dial needs Roman numerals.";
async function seed(from: number, count: number, memories: number) {
  // Keep the same recent window as the archive grows. Ten typed or recorded
  // exchanges and one two-message call per day, plus occasional learned facts.
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,
      answer,family_display_answer,status,context_revision,memory_done,voice_note,created_at)
    SELECT gen_random_uuid(),$1,$2,'synthetic',q,q,answer,answer,'complete',0,true,i%4=0,
      now()-i*interval '144 minutes'
    FROM generate_series($3::int,$4::int) i,
      LATERAL (SELECT ($5::text[])[1+i%6] AS q, ('Try number '||i||'. '||repeat('Start with a small experiment and see what changes. ',1+i%8)) AS answer) t`,
    [profile, thread, from, count, bodies],
  );
  await owner.query(
    `WITH calls AS (
    INSERT INTO device_calls(id,profile_id,conversation_id,binding_id,context_revision,started_at,ended_at)
    SELECT gen_random_uuid(),$1,$2,$3,0,now()-i*interval '1 day',now()-i*interval '1 day'+interval '2 minutes'
    FROM generate_series($4::int,$5::int) i RETURNING id,started_at)
    INSERT INTO device_call_messages(id,call_id,role,body,member_display,state,created_at)
    SELECT gen_random_uuid(),id,role,words,CASE WHEN role='user' THEN words END,'complete',started_at+offset_s*interval '1 second'
    FROM calls CROSS JOIN (VALUES ('user','Can I make the wings wider?',1),('assistant','Try a wider pair on the glider.',8)) q(role,words,offset_s)`,
    [profile, thread, a.binding, Math.ceil(from / 10), Math.floor(count / 10)],
  );
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,topic,terms,source,updated_at)
    SELECT $1,'I like building model '|| (ARRAY['trains','ships','bridges','planes'])[1+i%4] ||
      ' from kit '||i||'.','interests','model kit workshop hobby','automatic',now()-i*interval '2 days'
    FROM generate_series(1,$2::int) i ON CONFLICT(profile_id,text) DO NOTHING`,
    [profile, memories],
  );
  await owner.query(
    "ANALYZE turns; ANALYZE device_calls; ANALYZE device_call_messages; ANALYZE family_memories",
  );
}
async function timed<T>(work: () => Promise<T>) {
  const result = await work();
  const runs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await work();
    runs.push(performance.now() - start);
  }
  return { result, ms: Number(runs.sort((a, b) => a - b)[2].toFixed(1)) };
}

try {
  await owner.query("INSERT INTO conversations(id,profile_id,chat_title) VALUES($1,$2,'Paper crafts')", [
    other,
    profile,
  ]);
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,topic,source,updated_at,confirmed_at)
    VALUES ($1,$2,'interests','automatic',now()-interval '11 years',NULL),
           ($1,$3,'interests','automatic',now()-interval '5 years',now()),
           ($4,'I collect model trains at the solstice workshop. Sibling only.','interests','edited',now(),now())`,
    [profile, ...facts, b.profile],
  );
  const buried = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,family_display_question,answer,family_display_answer,
      status,context_revision,memory_done,created_at) VALUES ($1,$2,$3,$4,$4,'Shall we finish the dial?','Shall we finish the dial?',
      'complete',0,true,now()-interval '11 years')`,
    [buried, profile, thread, earlier],
  );
  const team = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,family_display_question,answer,family_display_answer,
      status,context_revision,memory_done,created_at) VALUES ($1,$2,$3,$4,$4,'Lovely!','Lovely!','complete',0,true,
      now()-interval '8 years')`,
    [team, profile, other, "I still cheer for the Harbor Comets."],
  );
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,topic,source,updated_at)
    VALUES ($1,'I collect sea glass.','interests','explicit',now()-interval '3 years'),
           ($1,'I like to birdwatch.','interests','edited',now()-interval '1 year')`,
    [profile],
  );
  let from = 1;
  for (const [count, memories] of [
    [30, 10],
    [3650, 150],
    [36500, 1000],
  ]) {
    await seed(from, count, memories);
    from = count + 1;
    const { result: context, ms: contextMs } = await timed(() => web(a));
    const { result: wire, ms: callMs } = await timed(async () => boundedLiveContext(await deviceContext(hash)));
    const live = JSON.parse(wire);
    const { result: hits, ms: historyMs } = await timed(() =>
      recall(a, "sundial", "history", "workshop model design"),
    );
    const found = await recall(a, "solstice model", "memories");
    const target = context.facts.findIndex((f) => f.text === facts[0]);
    const recent = context.facts.some((f) => f.text === facts[1]);
    const rank = hits.findIndex((h) => h.id === buried);
    const related = await recall(a, "favorite team", "history", "cheer support fan Comets");
    const result = {
      count,
      memories,
      webBytes: size(context),
      callBytes: Buffer.byteLength(wire),
      contextMs,
      callMs,
      historyMs,
      alternateRank: related.findIndex((h) => h.id === team) + 1,
      webRank: target + 1,
      memoryRank: found.findIndex((f) => f.text === facts[0]) + 1,
      historyRank: rank + 1,
      reinforced: recent,
      webTime: "time" in context.history.at(-1)!,
      callTime: "time" in live.history.at(-1),
    };
    console.log(JSON.stringify(result));
    assert.equal(context.history.length, 8);
    assert.ok(context.facts.length <= 18 && live.facts.length <= 16 && Buffer.byteLength(wire) <= 7900);
    assert.ok(context.recentCallSpeech!.length <= 12 && context.recentCallSpeech!.length > 0);
    assert.doesNotMatch(JSON.stringify(context) + wire, /Sibling only|Roman numerals/);
    assert.equal((await open(a, buried, "member"))?.text, earlier);
    assert.equal(await open(b, buried, "member"), undefined);
    if (!measure) {
      assert.ok(result.webRank > 0 && result.webRank <= 3, "allow room for the two reserved topic choices");
      assert.equal(result.memoryRank, 1, "the specific fact is still the best direct match");
      assert.equal(result.historyRank, 1, "the older unfinished project beats generic words in alternatives");
      assert.ok(result.alternateRank > 0, "a specific alternate still beats an unrelated generic word");
      assert.ok(context.facts.some((f) => f.text === "I like to birdwatch."));
      assert.equal(context.savedFactCount, memories + 4);
      assert.equal(live.savedFactCount, memories + 4);
      assert.ok(context.facts.every((f) => "asOf" in f && !("total" in f)));
      assert.ok(result.webTime && result.callTime && recent);
    }
  }
  const [main, secondary, sibling, foreign] = await Promise.all([
    web(a),
    web(a, other),
    web(b),
    deviceContext(b.hash),
  ]);
  assert.equal(secondary.history.length, 1);
  assert.equal(secondary.history[0].replyId, team);
  assert.doesNotMatch(JSON.stringify(main), /Harbor Comets/);
  assert.equal(secondary.recentCallSpeech, undefined);
  assert.deepEqual(secondary.facts, main.facts);
  assert.doesNotMatch(JSON.stringify(sibling) + foreign, /Helio|Roman numerals|glider|kit [0-9]/);
  assert.match(foreign, /Sibling only/);
  assert.deepEqual(await recall(b, "sundial"), []);
  assert.ok((await recall(a, "sundial")).some((r) => r.id === buried));
  console.log(
    "Passed scoped concurrent reads, a separate chat, paired calls and dated history across ten years.",
  );
} finally {
  await close();
}
