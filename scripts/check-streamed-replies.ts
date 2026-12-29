import { createFixtureAccount } from "./fixtures/account.ts";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Client } from "pg";
import { db, transaction } from "../lib/db";
import { projectRequestContext } from "../lib/project-threads";
import { deviceContext } from "../lib/device-conversation";
import { deviceContextChange } from "../lib/device-thread-context";
import { getAuth } from "../lib/auth";
import { BrowserTurnExecution } from "../lib/browser-turn-state";
import { directTurnScope } from "../lib/agent-binding";
import { runFamilyModelTurn } from "../lib/family-model-turn";
import { turnSettled } from "../lib/turn-preview";
import { drainHttpStreams } from "../lib/http-streams";
import { GET as savedEvents } from "../app/api/saved/events/route";
import { GET as stream } from "../app/api/conversations/stream/route";
import { GET as conversations } from "../app/api/conversations/route";
import { readCallTranscript, readTurns } from "../lib/chat-history";
import { scopedDb, setProfileScope } from "../lib/db-scope";
if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1"
)
  throw new Error(
    "Use a disposable Unix-socket Postgres fixture and synthetic auth as in docs/development/testing.md.",
  );
process.env.DO_INFERENCE_API_KEY = "fixture";
const pg = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await pg.connect();
const house = randomUUID(),
  profile = randomUUID(),
  turn = randomUUID(),
  token = randomUUID();
const email = randomUUID() + "@example.test",
  password = randomBytes(24).toString("hex"),
  auth = getAuth();
let userId: string | undefined;
const question = "Tell me about the fixture.",
  first = "First fixture words";
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const endPrimary = latch(),
  endReview = latch();
const timeout = AbortSignal.timeout(15000);
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const input = JSON.parse(String(init?.body));
  if (input.stream) {
    const en = new TextEncoder();
    function event(content: string, end = false) {
      return en.encode(
        "data: " +
          JSON.stringify({ choices: [{ delta: { content }, finish_reason: end ? "stop" : null }] }) +
          "\n\n",
      );
    }
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(event('{"kind":"say","text":"' + first));
          await endPrimary.promise;
          controller.enqueue(event(' and some more."}', true));
          controller.close();
        },
      }),
    );
  }
  await endReview.promise;
  return Response.json({
    choices: [
      {
        message: {
          content: input.messages[0].content.includes("literal message a family member") ? "ALLOW" : "DECLINE",
        },
        finish_reason: "stop",
      },
    ],
  });
};
try {
  await pg.query("INSERT INTO households(id,allow_devices) VALUES($1,true)", [house]);
  await pg.query(
    "INSERT INTO profiles(id,household_id,name,conversation_mode) VALUES($1,$2,'Stream fixture','managed')",
    [profile, house],
  );
  const chat = (await pg.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]))
    .rows[0].id;
  const { user } = await createFixtureAccount({ email, password, name: "Fixture member" });
  userId = user.id;
  await pg.query("INSERT INTO memberships(household_id,user_id,profile_id,role) VALUES($1,$2,$3,'member')", [
    house,
    user.id,
    profile,
  ]);
  const login = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  const headers = new Headers({
    cookie: login.headers
      .getSetCookie()
      .map((x) => x.split(";")[0])
      .join("; "),
  });
  const session = directTurnScope(profile);
  const scope = { id: turn, profileId: profile, sessionId: session, browserClaim: token };
  await pg.query(
    "INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,family_display_question,status,session_id) VALUES($1,$2,$3,0,$4,$4,'running',$5)",
    [turn, profile, chat, question, session],
  );
  await pg.query("INSERT INTO browser_turn_jobs(turn_id,profile_id,claim_token) VALUES($1,$2,$3)", [
    turn,
    profile,
    token,
  ]);
  const url =
    "http://localhost/api/conversations/stream?" + new URLSearchParams({ profile, conversation: chat, turn });
  const request = () => stream(new Request(url, { headers, signal: timeout }));
  const sse = await request();
  assert.equal(sse.status, 200);
  const reader = sse.body!.getReader();
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await next(), /"text":""/);
  const run = runFamilyModelTurn(scope, undefined, new BrowserTurnExecution(scope, timeout));
  assert.match(await next(), /First fixture words/);
  const active = (
    await pg.query("SELECT status,reply_preview,family_display_answer FROM turns WHERE id=$1", [turn])
  ).rows[0];
  assert.equal(active.status, "running");
  assert.equal(active.reply_preview, first);
  assert.equal(active.family_display_answer, null);
  endPrimary.resolve();
  endReview.resolve();
  assert.equal(await run, true);
  let settled = await next();
  while (settled && !settled.includes("event: settled")) settled = await next();
  assert.match(settled, /Response removed/);
  assert.match(settled, /"removed":true/);
  assert.match(await (await request()).text(), /Response removed/);
  const state = (
    await pg.query(
      "SELECT status,answer,family_display_answer,reply_preview,reply_withdrawn_at FROM turns WHERE id=$1",
      [turn],
    )
  ).rows[0];
  assert.equal(state.status, "complete");
  assert.equal(state.answer, "Response removed.");
  assert.equal(state.family_display_answer, state.answer);
  assert.equal(state.reply_preview, null);
  assert.ok(state.reply_withdrawn_at);
  assert.equal((await pg.query("SELECT 1 FROM browser_turn_jobs WHERE turn_id=$1", [turn])).rowCount, 0);
  assert.equal((await pg.query("SELECT 1 FROM family_memories WHERE profile_id=$1", [profile])).rowCount, 0);

  const hash = randomBytes(32);
  const binding = (
    await pg.query(
      "INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour') RETURNING id",
      [profile, chat, hash],
    )
  ).rows[0].id;
  await pg.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,status,question,family_display_question,answer,family_display_answer,created_at)
    SELECT gen_random_uuid(),$1,$2,$3,0,'complete','Hi','Hi','Hey','Hey',now()-make_interval(mins=>n*2+1) FROM generate_series(1,18) n`,
    [profile, chat, session],
  );
  await pg.query(
    `INSERT INTO device_calls(id,profile_id,conversation_id,binding_id,context_revision,started_at,ended_at)
    SELECT gen_random_uuid(),$1,$2,$3,0,now()-make_interval(mins=>n*2),now()-make_interval(mins=>n*2) FROM generate_series(1,18)n`,
    [profile, chat, binding],
  );
  const calls = (await pg.query("SELECT id FROM device_calls WHERE profile_id=$1", [profile])).rows;
  for (const { id } of calls) {
    await pg.query(
      `INSERT INTO device_call_messages(id,call_id,role,body,state,member_display) VALUES
    (gen_random_uuid(),$1,'user','private input','complete','Message hidden by family controls.'),(gen_random_uuid(),$1,'assistant','private output','withdrawn',NULL)`,
      [id],
    );
  }
  const view = scopedDb(profile, user.id);
  const page = await readTurns(view, profile, chat);
  assert.equal(page.items.length, 30);
  assert.ok(page.next);
  const older = await readTurns(view, profile, chat, page.next);
  const all = [...older.items, ...page.items];
  assert.equal(older.next, null);
  assert.equal(all.length, 37);
  assert.equal(new Set(all.map((r) => r.id)).size, 37);
  assert.equal(all.filter((r) => r.call).length, 18);
  for (const row of all.filter((r) => r.call)) {
    assert.deepEqual(row.call!.messages, []);
    const transcript = await readCallTranscript(view, profile, chat, row.id);
    assert.deepEqual(transcript!.messages.map((m) => m.body).sort(), [
      "Message hidden by family controls.",
      "Response removed.",
    ]);
  }
  assert.equal(JSON.stringify(all).includes("private input"), false);
  assert.equal(JSON.stringify(all).includes("private output"), false);
  assert.deepEqual(
    all.map((r) => r.sentTime),
    all.map((r) => r.sentTime).sort(),
  );
  const retryId = randomUUID();
  const callId = calls[0].id;
  await pg.query(
    "INSERT INTO device_call_messages(id,call_id,role,body,state) VALUES($1,$2,'user','Eligible after reviewer recovery.','complete')",
    [retryId, callId],
  );
  const retried = await readCallTranscript(view, profile, chat, callId);
  assert.equal(retried!.messages.find((m) => m.id === retryId)?.body, "Eligible after reviewer recovery.");
  assert.equal(
    (await pg.query("SELECT member_display FROM device_call_messages WHERE id=$1", [retryId])).rows[0]
      .member_display,
    "Eligible after reviewer recovery.",
  );
  // A crash must hide an unreviewed segment even before the background sweep.
  const orphan = randomUUID();
  await pg.query(
    `INSERT INTO device_calls(id,profile_id,conversation_id,binding_id,context_revision,lease_until)
    VALUES($1,$2,$3,$4,0,now()-interval '1 second')`,
    [orphan, profile, chat, binding],
  );
  await pg.query(
    "INSERT INTO device_call_messages(id,call_id,role,body,state) VALUES(gen_random_uuid(),$1,'assistant','unchecked audio','streaming')",
    [orphan],
  );
  const expired = (await readTurns(view, profile, chat, undefined, undefined, [orphan])).items[0].call!;
  assert.ok(expired.ended);
  assert.deepEqual(expired.messages, []);
  const transcript = (id: string, conversation = chat, target = profile, afterMessage?: string) => {
    const params = new URLSearchParams({ profile: target, conversation, transcript: id });
    if (afterMessage) params.set("afterMessage", afterMessage);
    return conversations(new Request("http://localhost/api/conversations?" + params, { headers }));
  };
  const opened = await transcript(orphan);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("cache-control"), "private, no-store");
  const crash = await opened.json();
  assert.equal(crash.messages[0].body, "Response removed.");
  assert.equal(crash.messages[0].state, "withdrawn");
  assert.equal((await transcript(callId, randomUUID())).status, 404);
  assert.equal((await transcript(callId, chat, randomUUID())).status, 404);
  assert.equal((await transcript(callId, chat, profile, crash.messages[0].id)).status, 404);
  assert.equal((await transcript("invalid")).status, 400);
  assert.equal(
    (
      await conversations(
        new Request(
          "http://localhost/api/conversations?profile=" +
            profile +
            "&conversation=" +
            chat +
            "&transcript=" +
            callId,
        ),
      )
    ).status,
    404,
  );
  await pg.query(
    `INSERT INTO device_call_messages(id,call_id,role,body,state)
    SELECT gen_random_uuid(),$1,'assistant','checked '||n,'complete' FROM generate_series(1,65)n`,
    [callId],
  );
  const part = await (await transcript(callId)).json();
  assert.equal(part.messages.length, 60);
  const rest = await (await transcript(callId, chat, profile, part.next)).json();
  assert.equal(rest.next, null);
  assert.equal(new Set([...part.messages, ...rest.messages].map((m) => m.id)).size, 68);
  assert.doesNotMatch(JSON.stringify(part), /private input|private output|pendingBody/);
  const last = rest.messages.at(-1);
  await pg.query("UPDATE device_call_messages SET state='withdrawn' WHERE id=$1", [last.id]);
  const updated = await (await transcript(callId, chat, profile, part.next)).json();
  assert.equal(updated.messages.at(-1).body, "Response removed.");
  await pg.query("DELETE FROM device_call_messages WHERE call_id=$1 AND body LIKE 'checked %'", [callId]);
  const initial = await deviceContext(hash);
  const kept = JSON.parse(initial).history;
  assert.equal(kept.length, 8);
  const secret = "private member input kept out of provider context";
  await pg.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,status,question,
    family_display_question,answer,family_display_answer) VALUES(gen_random_uuid(),$1,$2,$3,0,'complete',$4,
    'Message hidden by family controls.','Fixture response','Fixture response')`,
    [profile, chat, session, secret],
  );
  const advanced = await deviceContext(hash, undefined, initial);
  assert.equal(JSON.parse(advanced).history.length, 9);
  assert.ok(!advanced.includes(secret));
  assert.equal(deviceContextChange(initial, advanced).reset, false);
  const latestOnly = await deviceContext(hash);
  assert.equal(JSON.parse(latestOnly).history.length, 8);
  assert.ok(!latestOnly.includes(kept[0].id));
  await pg.query(
    "UPDATE turns SET reply_withdrawn_at=clock_timestamp(),answer='Response removed.',family_display_answer='Response removed.' WHERE id=$1",
    [kept[0].id],
  );
  assert.equal(deviceContextChange(advanced, await deviceContext(hash, undefined, advanced)).reset, true);
  const beforeRename = JSON.stringify({ files: [{ id: turn, name: "Earlier title" }] });
  const afterRename = JSON.stringify({ files: [{ id: turn, name: "Reviewed new title" }] });
  assert.equal(deviceContextChange(beforeRename, afterRename).reset, false);
  assert.match(deviceContextChange(beforeRename, afterRename).updates?.join("\n") ?? "", /Reviewed new title/);
  // During rollout the process must release idle SSE readers without
  // marking a still-owned request failed or ending a project.
  const pending = randomUUID();
  await pg.query(
    "INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,session_id) VALUES($1,$2,$3,0,$4,'running',$5)",
    [pending, profile, chat, question, session],
  );
  // A later project may use nearby conversation, but the withdrawn
  // exchange and the hidden member question must not become its brief.
  const prior = await transaction(async (client) => {
    await setProfileScope(client, profile, user.id);
    return projectRequestContext(client, profile, pending, true);
  });
  assert.ok(prior.some((item) => item.answer === "Hey"));
  assert.ok(prior.every((item) => item.question !== secret && item.question !== question));
  assert.ok(prior.some((item) => item.question === "Message hidden by family controls."));
  // Cancel before any preview arrives. A later wake must not leak a
  // subscription, even if the consumer has already stopped pulling.
  const openPending = async () => {
    const response = await stream(new Request(url.replace(turn, pending), { headers, signal: timeout }));
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /"text":""/);
    return reader;
  };
  const count = () => turnSettled.listenerCount(pending);
  const cancelled = await openPending();
  assert.equal(count(), 1);
  await cancelled.cancel();
  assert.equal(count(), 0);

  // The local notification carries no data. Losing membership after the
  // initial read must prevent the newly committed preview reaching the tab.
  const revoked = await openPending();
  await pg.query("DELETE FROM memberships WHERE user_id=$1 AND profile_id=$2", [user.id, profile]);
  await pg.query("UPDATE turns SET reply_preview='Inaccessible preview' WHERE id=$1", [pending]);
  turnSettled.emit(pending);
  const finalNotice = new TextDecoder().decode((await revoked.read()).value);
  assert.match(finalNotice, /event: settled/);
  assert.doesNotMatch(finalNotice, /Inaccessible preview/);
  assert.equal((await revoked.read()).done, true);
  assert.equal(count(), 0);
  await pg.query("UPDATE turns SET reply_preview=NULL WHERE id=$1", [pending]);
  await pg.query("INSERT INTO memberships(household_id,user_id,profile_id,role) VALUES($1,$2,$3,'member')", [
    house,
    user.id,
    profile,
  ]);
  const live = await openPending();
  const saved = (
    await savedEvents(
      new Request("http://localhost/api/saved/events?profile=" + profile, { headers, signal: timeout }),
    )
  ).body!.getReader();
  assert.equal((await saved.read()).done, false);
  drainHttpStreams();
  assert.equal((await live.read()).done, true);
  assert.equal(count(), 0);
  assert.equal((await saved.read()).done, true);
  assert.equal((await pg.query("SELECT status FROM turns WHERE id=$1", [pending])).rows[0].status, "running");
  console.log(
    "PASS: authorized SSE preview, disconnect before first text, access revocation, late recall/wipe, reconnect, memory exclusion, mixed history for 37 entries and 18 calls",
  );
} finally {
  endPrimary.resolve();
  endReview.resolve();
  await pg.query("DELETE FROM households WHERE id=$1", [house]);
  if (userId) await pg.query('DELETE FROM "user" WHERE id=$1', [userId]);
  await pg.end();
  await db.end();
}
