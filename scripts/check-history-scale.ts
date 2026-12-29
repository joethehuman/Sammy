import assert from "node:assert/strict";
import { readTurns, readCallTranscript } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import { displayOnly } from "../lib/family-transcript-display";
import { memoryHousehold } from "./fixtures/memory-household";
import { createReadiness } from "../server/readiness";

// Exercise both request keys through the restricted login on a migrated test database.
if (!/^check_[a-f0-9]+$/.test(process.env.PGDATABASE ?? "") || !process.env.PGUSER)
  throw new Error("Use an isolated check database and the restricted runtime role.");
const { owner, member, close } = await memoryHousehold();
try {
  const { profile, thread, user, binding } = await member();
  const view = scopedDb(profile, user);
  const size = 1000;
  await owner.query(
    `INSERT INTO device_calls(id,profile_id,conversation_id,binding_id,context_revision,started_at,ended_at,title_state)
    SELECT gen_random_uuid(),$1,$2,$3,0,now()-n*interval '1 hour',now()-n*interval '1 hour'+interval '5 minutes','legacy'
    FROM generate_series(1,$4::int) n`,
    [profile, thread, binding, size],
  );
  await owner.query(
    `INSERT INTO device_call_messages(id,call_id,role,body,state,member_display,created_at)
    SELECT gen_random_uuid(),id,'user','Question','complete','Question',started_at+n*interval '1 second'
    FROM device_calls CROSS JOIN generate_series(1,10) n WHERE profile_id=$1`,
    [profile],
  );
  await owner.query(
    `WITH speech AS (
    SELECT m.id,c.id AS call_id,m.created_at,row_number() OVER (PARTITION BY c.id ORDER BY m.created_at) AS n
    FROM device_calls c JOIN device_call_messages m ON m.call_id=c.id WHERE c.profile_id=$1
  ) INSERT INTO voice_attempts(binding_id,context_revision,state,client_turn_id,call_id,call_message_id,created_at)
    SELECT $2,0,'dispatched',sammy_call_request_key(call_id,id,n=1 AND get_byte(uuid_send(call_id),0)<128),
      CASE WHEN n=3 THEN call_id END,CASE WHEN n>1 THEN id END,created_at FROM speech WHERE n<=3`,
    [profile, binding],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,voice_attempt_id,
      question,family_display_question,answer,family_display_answer,status,created_at,answered_at,session_id)
    SELECT id,$1,$2,0,id,'Question','Question','Answer','Answer','complete',created_at,created_at,'fixture'
    FROM voice_attempts WHERE binding_id=$3`,
    [profile, thread, binding],
  );
  const ready = createReadiness();
  try {
    assert.equal(await ready.check(), true);
  } finally {
    await ready.close();
  }
  await owner.query("ANALYZE device_calls, device_call_messages, turns, voice_attempts, voice_bindings");
  const firstPage = () => readTurns(view, profile, thread, undefined, displayOnly);
  const start = performance.now();
  const page = await firstPage();
  const elapsed = Math.round(performance.now() - start);
  console.log(size, "calls, first page ms", elapsed);
  // Generous enough for a cold CI runner. The old nested loop took seconds.
  assert.ok(elapsed < 2000, "Slow history lookup with unlinked reservations");
  assert.equal(page.items.length, 30);
  assert.ok(page.items.every((row) => row.call));
  const opened = await readCallTranscript(view, profile, thread, page.items[0].id, undefined, displayOnly);
  assert.equal(opened?.messages.length, 13);
  const previous = await readTurns(view, profile, thread, page.next!, displayOnly);
  assert.equal(previous.items.length, 30);
  assert.equal(new Set([...previous.items, ...page.items].map((row) => row.id)).size, 60);
  const concurrent = await Promise.all(Array.from({ length: 4 }, firstPage));
  for (const result of concurrent) assert.deepEqual(result.items, page.items);
} finally {
  await close();
}
