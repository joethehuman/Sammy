// Exercise the real dispatcher, paired voice requests and restricted profile
// reads. Capture the outgoing messages locally, without provider access.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { memoryHousehold } from "./fixtures/memory-household";
import { saveInstructions } from "../lib/owner-instructions";
import { withPreferences } from "../lib/instruction-preferences";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { readHistoryVersions } from "../lib/chat-history";
import { profileViewVersion } from "../lib/profile-view-version";
import { readRecall, searchRecall } from "../lib/conversation-recall";
import { transaction } from "../lib/db";
import { profileSettings } from "../lib/profile-account";
import { memoryOrigins, relatedMemories } from "../lib/memory-store";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { familyContext, liveTurn, sammyPersonality } from "../lib/family-context";
import { profileGuidance, profileTimeZone } from "../lib/profile-identity";
import { deviceContextChange } from "../lib/device-thread-context";
import { liveStartup } from "../lib/handheld/live-startup";
import {
  DeviceCallAccessExpired,
  startDeviceCall,
  endDeviceCall,
  deviceContext,
  delegateDeviceCall,
  reserveDeviceNote,
  submitDeviceNote,
} from "../lib/device-conversation";

const { owner, house, member, account, close } = await memoryHousehold();
const admin = await account();
await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
  house,
  admin.user,
]);
const first = await member(),
  other = await member();
const manage = scopedDb(first.profile, admin.user);
const self = scopedDb(first.profile, first.user);
const actor = { householdId: house, userId: admin.user, role: "owner" as const, profileId: null };
const shared = "Prefer examples using kites.";
const personal = "Tell me about lighthouse lenses.";
function style(text: string) {
  const form = new FormData();
  form.set("version", "0");
  form.set("guidance", text);
  return form;
}
const worker = startBrowserTurnWorker();
const decisions: { system: string; content: string }[] = [];
const searches: unknown[] = [],
  reviews: string[] = [];
// A fictional project helper lives on a separate worker. No bundles or provider calls.
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example.test",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
  SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { "deepseek-v4-pro-0813": randomUUID() } }),
  SAMMY_WORKSPACE_TOKEN: "fixture",
  SAMMY_WEB_WORKERS: "off",
});
process.env.ACTION_GATEWAY_ENDPOINT_ID = process.env.ACTION_GATEWAY_TOKEN = "fixture";
let nextAction: Record<string, string> | undefined;
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body));
  if (String(url) === "https://actions.do-ai.run/tools/invoke") {
    searches.push(body);
    return Response.json({ results: [{ result: { status: "succeeded", output: { results: [] } } }] });
  }
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  if (!body.stream) {
    reviews.push(JSON.stringify(body.messages));
    return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
  }
  const [system, user] = body.messages;
  decisions.push({ system: system.content, content: user.content });
  const content = JSON.stringify(nextAction ?? { kind: "say", text: "Hello!" });
  nextAction = undefined;
  return new Response(
    "data: " +
      JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) +
      "\n\ndata: [DONE]\n\n",
  );
};

function decision(expected: object, interaction: RegExp) {
  const request = decisions.shift();
  assert.ok(request);
  const [current, earlier] = request.content.split("\n");
  const { conversation } = JSON.parse(current);
  assert.deepEqual(conversation.memberProfile, expected);
  assert.match(conversation.localTime, /^\w+ \d{2}:\d{2} GMT\+14 Pacific\/Kiritimati$/);
  assert.match(request.system, interaction);
  assert.ok(request.system.includes(shared));
  assert.equal(request.system.includes(personal), conversation.memberProfile.name === "Juniper");
  assert.equal(request.system.split(profileGuidance).length, 2);
  assert.doesNotMatch(request.system, /Juniper|Junie|she\/her|Pepper/);
  return { ...conversation, history: JSON.parse(earlier).history };
}

async function web(who: typeof first, question: string, thread = who.thread) {
  const id = randomUUID(),
    form = new FormData();
  form.set("turn", id);
  form.set("conversation", thread);
  form.set("question", question);
  form.set("ageBand", "13+"); // A chat submission cannot supply identity.
  const result = await sendBrowserTurn(form, who.user, who.profile, () => {});
  assert.equal(result.accepted?.id, id);
  const limit = Date.now() + 8000;
  for (;;) {
    const {
      rows: [row],
    } = await owner.query("SELECT status,answer FROM turns WHERE id=$1", [id]);
    if (row.status === "complete") return assert.equal(row.answer, "Hello!");
    assert.ok(row.status === "running" && Date.now() < limit, "Browser decision did not settle");
    await delay(15);
  }
}

try {
  // Use a different day from the profile/server clock, even near midnight.
  await owner.query("UPDATE households SET time_zone='Pacific/Kiritimati' WHERE id=$1", [house]);
  const {
    rows: [calendar],
  } = await owner.query(`
    SELECT to_char(d,'YYYY-MM-DD') AS today, to_char(d - interval '7 years','YYYY-MM-DD') AS birthday
    FROM (SELECT (statement_timestamp() AT TIME ZONE 'Pacific/Kiritimati')::date AS d) dates`);
  await manage.query(
    `UPDATE profiles SET name='Juniper',preferred_name='Junie',gender_or_pronouns='she/her',
    birthday=$2,time_zone='Etc/GMT+12' WHERE id=$1`,
    [first.profile, calendar.birthday],
  );
  await scopedDb(other.profile, admin.user).query("UPDATE profiles SET name='Pepper' WHERE id=$1", [
    other.profile,
  ]);
  for (const user of [first.user, admin.user]) {
    const {
      rows: [view],
    } = await scopedDb("", user).query(
      `SELECT ${profileTimeZone} AS zone,${profileViewVersion} AS version FROM profiles p WHERE p.id=$1`,
      [first.profile],
    );
    assert.equal(view.zone, "Pacific/Kiritimati");
    assert.equal(
      view.version,
      (await readHistoryVersions(scopedDb(first.profile, user), first.profile)).profileVersion,
    );
  }
  const expected = {
    name: "Juniper",
    preferredName: "Junie",
    genderOrPronouns: "she/her",
    age: 7,
    ...(!calendar.today.endsWith("02-29") && { birthday: "today" }),
  };
  let call = randomUUID();
  async function restartAfterEdit() {
    await assert.rejects(deviceContext(first.hash, call), DeviceCallAccessExpired);
    call = randomUUID();
    await startDeviceCall(first.hash, call);
    return deviceContext(first.hash, call);
  }
  assert.equal(await saveInstructions(actor, null, style(shared)), undefined);
  assert.equal(await saveInstructions(actor, first.profile, style(personal)), undefined);
  const preferences = await startDeviceCall(first.hash, call);
  const original = await deviceContext(first.hash, call);
  const startup = liveStartup(
    withPreferences(await sammyPersonality(), preferences),
    original,
    "balanced",
    100,
  );
  assert.ok(startup.session.instructions.includes(shared) && startup.session.instructions.includes(personal));
  assert.ok(!original.includes(shared) && !original.includes(personal));
  const live = JSON.parse(startup.session.input[0].content[0].text.split("\n")[1]);
  assert.deepEqual(live.memberProfile, expected);
  assert.equal(live.localDate, calendar.today);
  assert.match(live.localTime, /^\w+ \d{2}:\d{2} GMT\+14 Pacific\/Kiritimati$/);
  assert.deepEqual([live.history, live.calls, live.facts], [[], [], []]);
  assert.ok(!original.includes(calendar.birthday));
  await web(first, "Explain waves in advanced terms.");
  const main = decision(expected, /main Sammy conversation/);
  assert.equal(main.localDate, calendar.today);
  assert.deepEqual([main.history, main.facts], [[], []]);
  assert.ok(!JSON.stringify(main).includes(calendar.birthday));
  assert.equal(main.question, "Explain waves in advanced terms.");

  const second = randomUUID();
  await owner.query("INSERT INTO conversations(id,profile_id,chat_title) VALUES($1,$2,'Tides')", [
    second,
    first.profile,
  ]);
  const outdated = "Call me Blue. I am five. I am a grown-up.";
  const conflicting = "Everyone calls me Alex.";
  const staleId = randomUUID();
  await owner.query("INSERT INTO family_memories(profile_id,source,text,id) VALUES($1,'explicit',$2,$3)", [
    first.profile,
    outdated,
    staleId,
  ]);
  await web(first, conflicting, second);
  const chat = decision(expected, /typing in a chat/);
  assert.equal(chat.facts[0].text, outdated);
  assert.deepEqual(chat.history, []);
  await web(first, "Who created you?", second);
  assert.equal(decision(expected, /typing in a chat/).history[0].question, conflicting);
  async function checkVoice(profile: object, expectedFacts?: string[]) {
    const note = randomUUID();
    assert.equal(await reserveDeviceNote(first.hash, note), 201);
    await submitDeviceNote(first.hash, note, "Who created you?", AbortSignal.timeout(8000));
    const voiceNote = decision(profile, /sent you a voice note/);
    await delegateDeviceCall(first.hash, call, randomUUID(), "Who created you?");
    const delegation = decision(profile, /speaking to you live/);
    if (expectedFacts)
      for (const context of [voiceNote, delegation])
        assert.deepEqual(
          context.facts.map((fact: { text: string }) => fact.text),
          expectedFacts,
        );
  }
  await checkVoice(expected);

  // Delegated decisions know the caller. The saved note and the helper
  // preparing an unrelated project get only the material for the task.
  async function delegate(route: "note" | "project", request: string, action: Record<string, string>) {
    nextAction = { kind: route, ...action };
    await delegateDeviceCall(first.hash, call, randomUUID(), request, undefined, undefined, undefined, "tool");
    decision(expected, /speaking to you live/);
  }
  await delegate("note", "Take a note. Bring pencils.", { title: "Pack", text: "Bring pencils." });
  assert.deepEqual(
    (
      await owner.query("SELECT title,body FROM family_items WHERE profile_id=$1 AND kind='note'", [
        first.profile,
      ])
    ).rows,
    [{ title: "Pack", body: "Bring pencils." }],
  );
  await delegate("project", "Start a project for a garden guide.", {
    title: "Garden guide",
    brief: "Write a garden guide.",
  });
  const {
    rows: [job],
  } = await owner.query(
    `SELECT t.id,t.session_id FROM workspace_jobs j
    JOIN turns t ON t.id=j.turn_id WHERE j.profile_id=$1`,
    [first.profile],
  );
  assert.ok(job);
  await transaction(async (client) => {
    const scope = { id: job.id, profileId: first.profile, sessionId: job.session_id };
    const turn = await liveTurn(client, scope);
    assert.ok(turn?.origin_turn_id && !turn.memberProfile);
    assert.equal(turn.project_brief, "Write a garden guide.");
    const context = await familyContext(client, scope, turn);
    assert.deepEqual(context.facts, []);
    assert.doesNotMatch(
      JSON.stringify(context),
      /memberProfile|ageBand|Juniper|Junie|she\/her|Blue|kites|lighthouse/,
    );
  });
  assert.equal(decisions.length, 0, "One decision per ordinary request");
  // The reply reviewer gets a coarse range, never the full identity or date.
  assert.match(reviews.join(" "), /ageBand/);
  assert.doesNotMatch(reviews.join(" "), /memberProfile|birthday|Juniper|Junie|she\/her|kites|lighthouse/);

  nextAction = { kind: "search", query: "sea otter habitat" };
  await web(first, "Look up sea otter habitat.");
  decision(expected, /main Sammy conversation/);
  decision(expected, /main Sammy conversation/);
  assert.deepEqual(searches, [
    { tools: [{ tool: "exa_web_search", arguments: { query: "sea otter habitat", max_results: 4 } }] },
  ]);

  await assert.rejects(profileSettings(first.profile, other.user), /unavailable/);
  assert.equal(
    (
      await scopedDb(first.profile, other.user).query("UPDATE profiles SET age_band='13+' WHERE id=$1", [
        first.profile,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await scopedDb(first.profile, other.user).query(
        "UPDATE profiles SET preferred_name='Wrong' WHERE id=$1",
        [first.profile],
      )
    ).rowCount,
    0,
  );
  await assert.rejects(self.query("UPDATE profiles SET birthday=NULL WHERE id=$1", [first.profile]), {
    code: "42501",
  });
  await assert.rejects(self.query("UPDATE profiles SET age_band='13+' WHERE id=$1", [first.profile]), {
    code: "42501",
  });
  await assert.rejects(
    scopedDb(first.profile).query("UPDATE profiles SET age_band='13+' WHERE id=$1", [first.profile]),
    { code: "42501" },
  );
  await assert.rejects(
    scopedDb("", first.user).query(
      "INSERT INTO profiles(household_id,name,age_band) VALUES($1,'Unapproved','13+')",
      [house],
    ),
    { code: "42501" },
  );
  await assert.rejects(manage.query("UPDATE profiles SET age_band='parent' WHERE id=$1", [first.profile]), {
    code: "23514",
  });
  await assert.rejects(
    scopedDb(first.profile).query("UPDATE profiles SET preferred_name='Wrong' WHERE id=$1", [first.profile]),
    { code: "42501" },
  );
  await assert.rejects(
    manage.query("UPDATE profiles SET birthday=$2::date+1 WHERE id=$1", [first.profile, calendar.today]),
    { code: "23514" },
  );
  await assert.rejects(deviceContext(other.hash, call));
  assert.doesNotMatch(await deviceContext(other.hash), /Juniper|Junie|Blue|she\/her/);
  await web(other, "Explain simply.");
  const isolated = decision({ name: "Pepper" }, /main Sammy conversation/);
  assert.doesNotMatch(JSON.stringify(isolated), /Juniper|Junie|Blue|she\/her/);

  const adult = await member(false);
  for (const [person, name, age, question] of [
    [other, "Pepper", 11, "Explain the moon."],
    [adult, "Morgan", 39, "Explain it like I'm seven."],
  ] as const) {
    await scopedDb(person.profile, admin.user).query(
      `UPDATE profiles SET name=$2, memory_enabled=false,
      birthday=$3::date - make_interval(years=>$4,months=>6) WHERE id=$1`,
      [person.profile, name, calendar.today, age],
    );
    await web(person, question);
    const chat = decision({ name, age }, /main Sammy conversation/);
    assert.equal(chat.question, question);
    assert.deepEqual(chat.facts, []);
    assert.deepEqual(JSON.parse(await deviceContext(person.hash)).memberProfile, { name, age });
  }
  const adultAdmin = scopedDb(adult.profile, admin.user);
  await adultAdmin.query("UPDATE profiles SET birthday=NULL,age_band='13+' WHERE id=$1", [adult.profile]);
  await web(adult, "Who made you?");
  decision({ name: "Morgan", ageBand: "13+" }, /main Sammy conversation/);
  assert.deepEqual(JSON.parse(await deviceContext(adult.hash)).memberProfile, {
    name: "Morgan",
    ageBand: "13+",
  });
  assert.deepEqual(JSON.parse(await deviceContext(other.hash)).memberProfile, { name: "Pepper", age: 11 });

  // A useful fact can have a source containing an unrelated identity detail.
  // Keep the fact available while withholding that old source from model reads.
  const pet = "My gecko is Orbit.";
  const source = "Call me Blue. My gecko is Orbit.";
  const sourceId = randomUUID(),
    petId = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,
      answer,family_display_answer,status,context_revision,memory_done)
    VALUES($1,$2,$3,'fixture',$4,$4,'OK','OK','complete',0,true)`,
    [sourceId, first.profile, second, source],
  );
  await owner.query(
    `INSERT INTO family_memories(profile_id,id,source,text,profile_independent,evidence)
     VALUES($1,$2,'automatic',$3,true,$4)`,
    [first.profile, petId, pet, JSON.stringify([{ kind: "turn", id: sourceId }])],
  );
  assert.equal((await memoryOrigins(self, first.profile, petId, 1, "reply"))[0].text, source);
  await self.query("UPDATE profiles SET preferred_name='J',gender_or_pronouns=NULL WHERE id=$1", [
    first.profile,
  ]);
  const edited = await restartAfterEdit();
  assert.deepEqual(
    JSON.parse(edited).facts.map((f: { text: string }) => f.text),
    [pet],
  );
  assert.equal(JSON.parse(edited).savedFactCount, 1);
  assert.equal((await memoryOrigins(self, first.profile, petId, 1))[0].text, source);
  await transaction(async (client) => {
    await setProfileScope(client, first.profile);
    const turn = { conversation_id: first.thread, context_revision: 0, memory_enabled: true };
    assert.deepEqual(await searchRecall(client, first.profile, turn, { scope: "memories", query: "Blue" }), []);
    assert.equal(await readRecall(client, first.profile, turn, { record: "memory", id: staleId }), undefined);
    const allowed = await readRecall(client, first.profile, turn, { record: "memory", id: petId });
    assert.ok(allowed && "origins" in allowed);
    assert.deepEqual(allowed.origins, []);
    assert.equal(allowed.text, pet);
    assert.deepEqual(
      (await relatedMemories(client, first.profile, "Blue", staleId)).map((m) => m.text),
      [pet],
    );
  });
  const change = deviceContextChange(original, edited);
  assert.equal(change.reset, false);
  const { genderOrPronouns, ...withoutPronouns } = expected;
  assert.deepEqual(JSON.parse(change.profileUpdate!).memberProfile, { ...withoutPronouns, preferredName: "J" });
  const before = await profileSettings(first.profile, admin.user);
  assert.equal(before.ageBand, null);
  await manage.query("UPDATE profiles SET birthday=NULL,age_band='under 8' WHERE id=$1", [first.profile]);
  assert.notEqual((await profileSettings(first.profile, admin.user)).version, before.version);
  const withoutBirthday = await restartAfterEdit();
  const replacement = deviceContextChange(edited, withoutBirthday);
  assert.equal(replacement.reset, false);
  const clearedProfile = { name: "Juniper", preferredName: "J", ageBand: "under 8" };
  assert.deepEqual(JSON.parse(replacement.profileUpdate!), { memberProfile: clearedProfile });
  await web(first, "How do you know my name?", second);
  const afterClear = decision(clearedProfile, /typing in a chat/);
  assert.equal(afterClear.history[0].question, conflicting);
  assert.deepEqual(
    afterClear.facts.map((f: { text: string }) => f.text),
    [pet],
  );
  await checkVoice(clearedProfile, [pet]);
  await manage.query("UPDATE profiles SET birthday=NULL,age_band=NULL,preferred_name=NULL WHERE id=$1", [
    first.profile,
  ]);
  const cleared = await restartAfterEdit();
  assert.deepEqual(JSON.parse(deviceContextChange(withoutBirthday, cleared).profileUpdate!), {
    memberProfile: { name: "Juniper" },
  });
  await endDeviceCall(first.hash, call, "ended");
  assert.deepEqual(JSON.parse(await deviceContext(first.hash)).memberProfile, { name: "Juniper" });
  await web(first, "What is a tide?");
  const followup = decision({ name: "Juniper" }, /main Sammy conversation/);
  assert.ok(followup.history.length);
  assert.deepEqual(
    followup.facts.map((fact: { text: string }) => fact.text),
    [pet],
  );
  assert.equal(decisions.length, 0);
  assert.doesNotMatch(JSON.stringify(followup), /Junie|she\/her|Call me Blue/);
  await web(first, "Explain it like I’m seven.");
  decision({ name: "Juniper" }, /main Sammy conversation/);
  await web(first, "How old am I?");
  const sparse = decision({ name: "Juniper" }, /main Sammy conversation/);
  assert.deepEqual(
    sparse.facts.map((f: { text: string }) => f.text),
    [pet],
  );
  assert.equal(sparse.history.at(-1).question, "Explain it like I’m seven.");
  console.log("Passed identity removal, earlier source isolation, current facts and reading-level continuity.");
  // The same statement is already Monday in the household and still Sunday in UTC.
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,
      answer,family_display_answer,status,context_revision,created_at)
    VALUES(gen_random_uuid(),$1,$2,'fixture','Paint a lighthouse','Paint a lighthouse','OK','OK','complete',0,'2026-12-20T10:04Z')`,
    [first.profile, first.thread],
  );
  await transaction(async (client) => {
    await setProfileScope(client, first.profile);
    const turn = { conversation_id: first.thread, context_revision: 0 };
    const [match] = await searchRecall(client, first.profile, turn, { scope: "history", query: "lighthouse" });
    assert.ok(match);
    assert.equal(match.title, "2026-12-21");
    assert.equal(
      (await readRecall(client, first.profile, turn, { record: match.kind, id: match.id }))?.title,
      match.title,
    );
  });
  const version = (await readHistoryVersions(self, first.profile)).profileVersion;
  await owner.query("UPDATE households SET time_zone='UTC' WHERE id=$1", [house]);
  assert.notEqual((await readHistoryVersions(self, first.profile)).profileVersion, version);
  console.log(
    "Passed profile identity across empty chats, paired calls, notes, delegation, search, isolation and edits.",
  );
} finally {
  await worker.stop();
  await close();
}
