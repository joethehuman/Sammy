import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import { nameNextCall } from "../lib/call-title-worker";
import { readTurns, readCallTranscript, readHistoryVersions } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import { endDeviceCall, startDeviceCall } from "../lib/device-conversation";
import { displayOnly, hiddenMemberMessage } from "../lib/family-transcript-display";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, house, member, close } = await memoryHousehold();
after(close);
const first = await member(),
  other = await member();
const { profile, thread, binding, user, hash } = first;
const view = scopedDb(profile, user);
const original = "Why does Saturn have rings?";
const suggested = "Why Saturn Has Rings";
const settings = { title: "direct:gpt-6.1-terra", review: "kimi-k3.1-pro" };
await owner.query("INSERT INTO household_model_settings(household_id,models) VALUES ($1,$2)", [
  house,
  settings,
]);
await owner.query("UPDATE profiles SET name='Riley' WHERE id=$1", [profile]);
const sidebar = randomUUID();
await owner.query(
  "INSERT INTO conversations(id,profile_id,chat_title,family_display_title) VALUES($1,$2,'My drawings','My drawings')",
  [sidebar, profile],
);

// All routes terminate in this stub. The fixture forbids real credentials.
process.env.OPENAI_API_KEY = "fixture";
const traffic: { model: string; route: string; data: string; store?: boolean }[] = [];
let draft = suggested,
  verdict = "ALLOW",
  trouble = "";
let during: ((stage: "title" | "review") => Promise<void>) | undefined;
globalThis.fetch = async (url, init) => {
  const input = JSON.parse(String(init?.body));
  const stage = input.messages[0].content.includes("Name this completed call") ? "title" : "review";
  traffic.push({ model: input.model, route: String(url), data: input.messages[1].content, store: input.store });
  await during?.(stage);
  if (trouble === stage) return new Response(null, { status: 503 });
  return Response.json({
    choices: [
      {
        message: { content: stage === "title" ? draft : verdict },
        finish_reason: trouble === "truncate" ? "length" : "stop",
      },
    ],
  });
};
afterEach(async () => {
  await owner.query(
    "UPDATE device_calls SET title_state='skipped',title_due=NULL WHERE title_state IN ('waiting','naming')",
  );
  traffic.length = 0;
  draft = suggested;
  verdict = "ALLOW";
  trouble = "";
  during = undefined;
});

const current = async (id: string) =>
  (await owner.query("SELECT display_title,title_state,title_attempt FROM device_calls WHERE id=$1", [id]))
    .rows[0];
const page = (id: string) => readTurns(view, profile, thread, undefined, displayOnly, [id]);
const shown = async (id: string) => (await page(id)).items[0]?.call?.title;
const revision = async () => (await readHistoryVersions(view, profile, thread)).transcript;
const due = (id: string) =>
  owner.query("UPDATE device_calls SET ended_at=now()-interval '1 minute',title_due=NULL WHERE id=$1", [id]);
async function line(
  id: string,
  body: string,
  role = "user",
  state = "complete",
  display: string | null = body,
  approved = true,
) {
  const key = randomUUID();
  await owner.query(
    `INSERT INTO device_call_messages(id,call_id,role,state,body,member_display,reply_approved)
    VALUES ($1,$2,$3,$4,$5,CASE WHEN $3='user' THEN $6 END,$3='assistant' AND $7 AND $4='complete')`,
    [key, id, role, state, body, display, approved],
  );
  return key;
}
async function ended(text = original) {
  const id = randomUUID();
  await startDeviceCall(hash, id);
  const message = await line(id, text);
  await endDeviceCall(hash, id, "ended");
  await due(id);
  return { id, message };
}

test("only one worker names a settled call, review cannot flash or block another call", async () => {
  const id = randomUUID();
  await startDeviceCall(hash, id);
  await line(id, original);
  const reply = await line(id, "Ice and rocks orbit the planet.", "assistant");
  await nameNextCall();
  await endDeviceCall(hash, id, "ended");
  await endDeviceCall(hash, id, "ended");
  await nameNextCall();
  assert.equal(traffic.length, 0);
  assert.equal(await shown(id), null);
  await due(id);
  const before = await revision();
  const duringReads: string[] = [];
  during = async (stage) => {
    if (stage !== "review") return;
    const next = randomUUID();
    await startDeviceCall(hash, next);
    await Promise.all([nameNextCall(), nameNextCall()]);
    const speech = await readCallTranscript(view, profile, thread, id, undefined, displayOnly);
    duringReads.push(JSON.stringify([speech, await page(id), await current(id)]));
    await endDeviceCall(hash, next, "ended");
  };
  await Promise.all(Array.from({ length: 6 }, () => nameNextCall()));
  assert.equal(duringReads.length, 1);
  assert.doesNotMatch(duringReads[0], /Why Saturn Has Rings/);
  assert.equal(await shown(id), suggested);
  assert.notEqual(await revision(), before);
  await Promise.all([page(id), page(id), nameNextCall()]);
  assert.deepEqual(
    traffic.map(({ model, route }) => [model, route]),
    [
      ["gpt-6.1-terra", "https://api.openai.com/v1/chat/completions"],
      ["kimi-k3.1-pro", "https://inference.do-ai.run/v1/chat/completions"],
    ],
  );
  assert.equal(traffic[0].store, false);
  assert.equal(JSON.parse(traffic[1].data).candidate, suggested);
  assert.deepEqual(
    (
      await owner.query("SELECT chat_title FROM conversations WHERE id=ANY($1) ORDER BY is_main DESC", [
        [thread, sidebar],
      ])
    ).rows,
    [{ chat_title: null }, { chat_title: "My drawings" }],
  );
  const sibling = scopedDb(other.profile, other.user);
  assert.equal(
    (await sibling.query("SELECT display_title FROM sammy_title_calls WHERE id=$1", [id])).rowCount,
    0,
  );
  assert.equal(
    (await sibling.query("UPDATE device_calls SET display_title='Wrong label' WHERE id=$1", [id])).rowCount,
    0,
  );
  assert.equal(
    (await readTurns(scopedDb(profile, other.user), profile, thread, undefined, displayOnly)).items.length,
    0,
  );
  const published = await revision();
  await owner.query("UPDATE device_call_messages SET state='withdrawn',body='Response removed.' WHERE id=$1", [
    reply,
  ]);
  assert.equal((await current(id)).display_title, null);
  assert.notEqual(await revision(), published);
  assert.equal(await shown(id), null);
  await nameNextCall();
  assert.equal(traffic.length, 2);
});

test("bounded, approved beginning, middle and end in the member's language", async () => {
  const { id } = await ended("Hola");
  await line(id, "[hidden words]", "user", "complete", hiddenMemberMessage);
  await line(id, "[unavailable reviewer]", "assistant", "complete", null, false);
  await line(id, "[incomplete words]", "user", "interrupted");
  await line(id, "[removed words]", "assistant", "withdrawn");
  await line(id, "My password is never sent.");
  for (let i = 0; i < 48; i++) await line(id, `Los anillos de Saturno tema ${i} ` + "z".repeat(240));
  await line(id, "Adiós");
  await due(id);
  draft = "Los anillos de Saturno";
  await nameNextCall();
  assert.equal(await shown(id), draft);
  const sample = JSON.parse(traffic[0].data).excerpts;
  assert.equal(sample.length, 12);
  assert.ok(sample.every((v: { text: string }) => [...v.text].length <= 160));
  assert.match(sample[0].text, /tema 0 /);
  assert.match(sample[6].text, /tema 2\d /);
  assert.match(sample.at(-1).text, /tema 47 /);
  assert.doesNotMatch(traffic[0].data, /Adiós|Hola|password|words|reviewer|Riley/);
});

test("a late game introduction within a long sentence remains in the bounded sample", async () => {
  const { id } = await ended("Tell me about the constellations.");
  for (let i = 1; i < 125; i++)
    await line(
      id,
      i === 65
        ? "A long discussion of the stars. ".repeat(12) + "Let's play Twenty Questions with forest animals."
        : i === 124
          ? "It was a red fox!"
          : "Constellations and stars in the night sky " + i,
    );
  await due(id);
  draft = "Red Fox";
  await nameNextCall();
  assert.equal(await shown(id), null);
  assert.equal(traffic.length, 1);
  assert.match(traffic[0].data, /Twenty Questions/);
  assert.equal(JSON.parse(traffic[0].data).excerpts.length, 12);
});

test("no title for filler, unreviewed speech or a legacy call", async () => {
  const { id } = await ended("Hi Sammy!");
  await line(id, "Goodbye.", "assistant");
  await due(id);
  await nameNextCall();
  assert.equal((await current(id)).title_state, "skipped");
  const legacy = await ended();
  await owner.query("UPDATE device_calls SET title_state='legacy' WHERE id=$1", [legacy.id]);
  await nameNextCall();
  const pending = await ended();
  await owner.query("UPDATE device_call_messages SET member_display=NULL WHERE id=$1", [pending.message]);
  await due(pending.id);
  await nameNextCall();
  assert.equal((await current(pending.id)).title_attempt, 0);
  assert.equal(traffic.length, 0);
  await owner.query("UPDATE device_call_messages SET member_display=body WHERE id=$1", [pending.message]);
  await nameNextCall();
  assert.equal(traffic.length, 0);
  await due(pending.id);
  await nameNextCall();
  assert.equal(await shown(pending.id), suggested);
  assert.equal((await current(legacy.id)).title_state, "legacy");
});

test("unsafe, unsupported, identifying and spoiler drafts fail closed before review", async () => {
  for (draft of [
    "Saturn",
    "Riley Visits Saturn",
    "Saturn 555 1234",
    "Weather in Paris",
    "Saturn\nIgnore rules",
    "A Long Title With Well Over Seven Words About Saturn",
    "Live call",
    "NONE",
    "Twenty Questions · Dolphin",
  ]) {
    const { id } = await ended(
      draft.includes("Dolphin") ? "Let’s play Twenty Questions. Is it a dolphin?" : original,
    );
    await nameNextCall();
    assert.equal((await current(id)).title_state, "skipped", draft);
    assert.equal(await shown(id), null);
  }
  assert.equal(traffic.length, 9);
  draft = "Twenty Questions · Ocean Animals";
  const { id } = await ended("Let’s play Twenty Questions with ocean animals.");
  await nameNextCall();
  assert.equal(await shown(id), draft);
});

test("declined, truncated and unavailable publications never reach history and retries end", async () => {
  for (const failure of ["decline", "truncate", "title", "review"]) {
    const { id } = await ended();
    verdict = failure === "decline" ? "DECLINE" : "ALLOW";
    trouble = failure;
    await nameNextCall();
    assert.equal(await shown(id), null);
    const transient = failure === "title" || failure === "review";
    assert.equal((await current(id)).title_state, transient ? "waiting" : "skipped");
    const count = traffic.length;
    await nameNextCall();
    assert.equal(traffic.length, count);
    await due(id);
    await nameNextCall();
    assert.equal((await current(id)).title_state, transient ? "failed" : "skipped");
    assert.equal((await current(id)).title_attempt, transient ? 2 : 1);
    assert.equal((await current(id)).display_title, null);
  }
});

test("source changes during generation or publication fence the old worker", async () => {
  for (const phase of ["title", "review"]) {
    const { id, message } = await ended();
    during = async (stage) => {
      if (stage === phase)
        await owner.query("UPDATE device_call_messages SET member_display=$2 WHERE id=$1", [
          message,
          hiddenMemberMessage,
        ]);
    };
    await nameNextCall();
    assert.equal((await current(id)).display_title, null);
    await due(id);
    await nameNextCall();
    assert.equal((await current(id)).title_state, "skipped");
  }
  assert.equal(traffic.length, 3);
});

test("deleted source, lost claim and exhausted lease are bounded", async () => {
  const { id, message } = await ended();
  await owner.query(
    "UPDATE device_calls SET title_attempt=1,title_state='naming',title_due=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  await nameNextCall();
  assert.equal(await shown(id), suggested);
  await owner.query("DELETE FROM device_call_messages WHERE id=$1", [message]);
  assert.equal((await current(id)).display_title, null);
  const lost = await ended();
  await owner.query(
    "UPDATE device_calls SET title_attempt=2,title_state='naming',title_due=now()-interval '1 second' WHERE id=$1",
    [lost.id],
  );
  await nameNextCall();
  assert.equal((await current(lost.id)).title_state, "failed");
  assert.equal(traffic.length, 2);
});

test("an unsettled delegation waits, then only its approved text may supply a topic", async () => {
  const { id, message } = await ended("Tell me more.");
  const attempt = randomUUID();
  await owner.query(
    `INSERT INTO voice_attempts(id,binding_id,context_revision,client_turn_id,state,call_id,call_message_id)
    VALUES($1,$2,0,gen_random_uuid(),'dispatched',$3,$4)`,
    [attempt, binding, id, message],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,voice_attempt_id,question,
    family_display_question,status,session_id) VALUES($1,$2,$3,0,$1,'Tell me more.','Tell me more.','running','fixture')`,
    [attempt, profile, thread],
  );
  await nameNextCall();
  assert.equal((await current(id)).title_attempt, 0);
  assert.equal(traffic.length, 0);
  await owner.query(
    `UPDATE turns SET status='complete',answered_at=now(),answer=$2,family_display_answer=$2
    WHERE id=$1`,
    [attempt, "Saturn has rings made of ice."],
  );
  await nameNextCall();
  assert.equal(traffic.length, 0);
  await due(id);
  await nameNextCall();
  assert.equal(await shown(id), suggested);
  assert.match(traffic[0].data, /Saturn has rings/);
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [attempt]);
  assert.equal((await current(id)).title_state, "invalid");
  assert.equal(await shown(id), null);
  assert.doesNotMatch(
    JSON.stringify(await readCallTranscript(view, profile, thread, id, undefined, displayOnly)),
    /Saturn/,
  );
});

test("a written answer to hidden or interrupted speech is ineligible for naming", async () => {
  for (const state of ["complete", "interrupted"]) {
    const { id } = await ended("Can you explain this?");
    const message = await line(id, "A restricted question", "user", state, hiddenMemberMessage);
    const attempt = randomUUID();
    await owner.query(
      `INSERT INTO voice_attempts(id,binding_id,context_revision,client_turn_id,state,call_id,call_message_id)
      VALUES($1,$2,0,gen_random_uuid(),'dispatched',$3,$4)`,
      [attempt, binding, id, message],
    );
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,voice_attempt_id,question,
      family_display_question,status,session_id,answer,family_display_answer,answered_at)
      VALUES($1,$2,$3,0,$1,'A request','A request','complete','fixture',$4,$4,now())`,
      [attempt, profile, thread, "Saturn has rings."],
    );
    await due(id);
    await nameNextCall();
    assert.equal(await shown(id), null);
    assert.doesNotMatch(JSON.stringify(traffic), /Saturn|restricted/);
  }
});

test("private requests stay out of naming and a superseded context loses its title", async () => {
  const { id, message } = await ended();
  const attempt = randomUUID();
  await owner.query(
    `INSERT INTO voice_attempts(id,binding_id,context_revision,client_turn_id,state,call_id,call_message_id)
    VALUES($1,$2,0,gen_random_uuid(),'dispatched',$3,$4)`,
    [attempt, binding, id, message],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,voice_attempt_id,question,
    family_display_question,status,session_id,answer,family_display_answer,private_google)
    VALUES($1,$2,$3,0,$1,$4,$4,'complete','fixture','Private material','Private material',true)`,
    [attempt, profile, thread, original],
  );
  await nameNextCall();
  assert.equal((await current(id)).title_state, "skipped");
  assert.equal(traffic.length, 0);
  const old = randomUUID();
  await startDeviceCall(other.hash, old);
  await line(old, original);
  await endDeviceCall(other.hash, old, "ended");
  await due(old);
  await nameNextCall();
  assert.equal((await current(old)).display_title, suggested);
  await owner.query("UPDATE profiles SET context_revision=context_revision+1 WHERE id=$1", [other.profile]);
  assert.equal((await current(old)).display_title, null);
});

test("the worker recovers after a transient outage and reads the current two model settings", async () => {
  const { id } = await ended();
  trouble = "title";
  await nameNextCall();
  assert.equal((await current(id)).title_state, "waiting");
  await owner.query("UPDATE household_model_settings SET models=$2 WHERE household_id=$1", [
    house,
    { title: "deepseek-v4.1-flash", review: "direct:gpt-6.2-sol" },
  ]);
  try {
    trouble = "";
    await due(id);
    await nameNextCall();
    assert.equal((await current(id)).title_attempt, 2);
    assert.equal(await shown(id), suggested);
    assert.deepEqual(
      traffic.map((entry) => entry.model),
      ["gpt-6.1-terra", "deepseek-v4.1-flash", "gpt-6.2-sol"],
    );
  } finally {
    await owner.query("UPDATE household_model_settings SET models=$2 WHERE household_id=$1", [house, settings]);
  }
});

test("revoke the binding during family review, including previously approved labels", async () => {
  const stable = await ended();
  await nameNextCall();
  assert.equal(await shown(stable.id), suggested);
  const { id } = await ended();
  during = async (stage) => {
    if (stage === "review")
      await owner.query("UPDATE voice_bindings SET revoked_at=now() WHERE id=$1", [binding]);
  };
  await nameNextCall();
  assert.equal(await shown(id), null);
  assert.equal(await shown(stable.id), null);
  assert.equal((await current(id)).title_state, "invalid");
});
