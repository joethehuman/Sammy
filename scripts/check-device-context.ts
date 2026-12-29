// Runs only under the disposable PostgreSQL rehearsal. No model, microphone,
// DNS, public board connection or speech service participates in this check.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { insertManagedTurn } from "../lib/managed-turn";
import {
  deviceContext,
  reserveDeviceNote,
  saveDeviceSpeech,
  startDeviceCall,
  validateCallHandoff,
} from "../lib/device-conversation";
import { finishTranscription, reserveVoice } from "../lib/voice-turn";
import { pairedDevice } from "../server/family-voice";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, house, account, member, close } = await memoryHousehold();
try {
  const admin = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const child = await member(),
    sibling = await member();
  const { profile, hash } = child;
  const db = scopedDb(profile, admin.user);
  const read = async () => {
    const binding = await pairedDevice(hash);
    assert.ok(binding);
    return binding.deviceContextRevision;
  };
  const change = (values: string) => db.query("UPDATE profiles SET " + values + " WHERE id=$1", [profile]);
  const call = async () => {
    const id = randomUUID();
    await startDeviceCall(hash, id);
    return id;
  };
  assert.equal(await read(), 0);
  for (const column of [
    "device_context_revision",
    "note_stream_revision",
    "identity_revision",
    "identity_changed_at",
  ]) {
    const {
      rows: [privileges],
    } = await db.query(
      "SELECT has_column_privilege('profiles',$1::text,'UPDATE') AS writable,has_column_privilege('profiles',$1::text,'SELECT') AS readable",
      [column],
    );
    assert.deepEqual(privileges, { writable: false, readable: true });
  }
  const live = await call();
  assert.equal((await pairedDevice(hash))?.streamNotes, false);
  assert.equal((await pairedDevice(hash))?.noteStreamRevision, 0);
  await assert.rejects(
    scopedDb(profile, child.user).query("UPDATE profiles SET stream_notes=true WHERE id=$1", [profile]),
    { code: "42501" },
  );
  await change("stream_notes=true");
  const firstGrant = await pairedDevice(hash);
  assert.equal(firstGrant?.streamNotes, true);
  const note = randomUUID();
  assert.equal(await reserveDeviceNote(hash, note), 201);
  await change("stream_notes=false");
  await change("stream_notes=true");
  const renewedGrant = await pairedDevice(hash);
  assert.equal(renewedGrant?.streamNotes, true);
  assert.equal(renewedGrant?.noteStreamRevision, 1);
  assert.equal(renewedGrant?.deviceContextRevision, firstGrant?.deviceContextRevision);
  assert.equal(
    (
      await owner.query("SELECT state FROM voice_attempts WHERE binding_id=$1 AND client_turn_id=$2", [
        child.binding,
        note,
      ])
    ).rows[0].state,
    "transcribing",
  );
  await validateCallHandoff(hash, live);
  const other = randomUUID();
  await startDeviceCall(sibling.hash, other);
  const {
    rows: [fact],
  } = await db.query(
    "INSERT INTO family_memories(profile_id,text,source) VALUES ($1,'I enjoy puzzles.','automatic') RETURNING id",
    [profile],
  );
  await db.query("UPDATE family_memories SET text='I enjoy wooden puzzles.' WHERE id=$1", [fact.id]);
  await change("allow_auto_memory=false, permit_dictation=false, permit_google=false");
  await db.query("UPDATE households SET allow_location=true,allow_weather=true WHERE id=$1", [house]);
  assert.equal(await read(), 0);
  await validateCallHandoff(hash, live);
  const context = await deviceContext(hash, live);
  assert.ok(Array.isArray(JSON.parse(context).tools));
  assert.doesNotMatch(
    context,
    /device_?context_?revision|permit_location|memory_enabled|stream_?notes|note_?stream_?revision/i,
  );
  for (const secret of [
    house,
    profile,
    child.binding,
    child.thread,
    live,
    hash.toString("hex"),
    hash.toString("base64"),
  ])
    assert.equal(context.includes(secret), false);

  // A known quiet boundary stops admission and still lets an existing answer drain.
  await change(
    "quiet_start=(now() AT TIME ZONE 'UTC' - interval '1 hour')::time, quiet_end=(now() AT TIME ZONE 'UTC' + interval '1 hour')::time",
  );
  assert.equal((await pairedDevice(hash))?.quiet, true);
  assert.equal(await reserveDeviceNote(hash, randomUUID()), 403);
  await assert.rejects(validateCallHandoff(hash, live));
  await deviceContext(hash, live);
  assert.equal(await read(), 0);
  await change("quiet_start=NULL, quiet_end=NULL");
  await saveDeviceSpeech(hash, live, randomUUID(), "assistant", "A pending draft", "streaming");
  await saveDeviceSpeech(
    hash,
    live,
    randomUUID(),
    "assistant",
    "A prior answer",
    "complete",
    undefined,
    undefined,
    true,
  );
  await change("memory_enabled=false");
  await change("memory_enabled=true");
  assert.equal(await read(), 1);
  await assert.rejects(validateCallHandoff(hash, live));
  await assert.rejects(saveDeviceSpeech(hash, live, randomUUID(), "assistant", "Late answer", "complete"));
  assert.equal(
    await reserveVoice(hash, randomUUID(), { managedOnly: true, callId: live, callMessageId: randomUUID() }),
    410,
  );
  assert.equal((await finishTranscription(hash, note, "Stale note", true, true)).status, 410);
  const messages = await db.query(
    "SELECT body,state FROM device_call_messages WHERE call_id=$1 ORDER BY state",
    [live],
  );
  assert.deepEqual(messages.rows, [
    { body: "A prior answer", state: "complete" },
    { body: "Response removed.", state: "withdrawn" },
  ]);
  await validateCallHandoff(sibling.hash, other);

  const edited = await call();
  await db.query("UPDATE family_memories SET text='I enjoy logic puzzles.',source='explicit' WHERE id=$1", [
    fact.id,
  ]);
  await assert.rejects(validateCallHandoff(hash, edited));
  const removed = await call();
  await db.query("DELETE FROM family_memories WHERE id=$1", [fact.id]);
  await assert.rejects(validateCallHandoff(hash, removed));
  assert.equal(await read(), 3);

  // A submitted note owns an app turn after the gateway has detached.
  const submitted = randomUUID();
  assert.equal(await reserveDeviceNote(hash, submitted), 201);
  const {
    rows: [attempt],
  } = await owner.query(
    "UPDATE voice_attempts SET state='dispatched' WHERE binding_id=$1 AND client_turn_id=$2 RETURNING id",
    [child.binding, submitted],
  );
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    assert.ok(
      await insertManagedTurn(client, {
        id: attempt.id,
        profileId: profile,
        revision: 0,
        conversationId: child.thread,
        sessionId: directTurnScope(profile),
        question: "A submitted note",
        voiceAttemptId: attempt.id,
        voiceNote: true,
      }),
    );
    await client.query("UPDATE turns SET reply_preview='Draft' WHERE id=$1", [attempt.id]);
  });
  let revision = 3;
  await change("memory_enabled=false");
  revision++;
  for (const value of [
    "name='Jamie'",
    "preferred_name='Jay'",
    "gender_or_pronouns='they/them'",
    "birthday='2016-02-29'",
    "birthday=NULL,age_band='8–12'",
    "age_band=NULL",
    "gender_or_pronouns=NULL",
    "preferred_name=NULL",
  ]) {
    const active = await call();
    await change("preferred_name=preferred_name,birthday=birthday,age_band=age_band,color='#298176'");
    await validateCallHandoff(hash, active);
    const pendingNote = randomUUID();
    assert.equal(await reserveDeviceNote(hash, pendingNote), 201);
    await change(value);
    assert.equal(await read(), ++revision);
    await assert.rejects(validateCallHandoff(hash, active));
    assert.equal((await finishTranscription(hash, pendingNote, "Stale note", true, true)).status, 410);
  }
  await validateCallHandoff(sibling.hash, other);
  assert.deepEqual(JSON.parse(await deviceContext(hash)).memberProfile, { name: "Jamie" });
  await change("memory_enabled=true");
  console.log("Passed name, pronoun, birthday and range changes during calls and notes with memory off.");
  for (const feature of ["workspace", "location", "weather", "web", "images"]) {
    const active = await call();
    await change("permit_" + feature + "=false");
    await change("permit_" + feature + "=true");
    assert.equal(await read(), ++revision);
    await assert.rejects(validateCallHandoff(hash, active));
  }
  assert.deepEqual((await db.query("SELECT status,reply_preview FROM turns WHERE id=$1", [attempt.id])).rows, [
    { status: "cancelled", reply_preview: null },
  ]);
  assert.equal(
    (await owner.query("SELECT state FROM voice_attempts WHERE id=$1", [attempt.id])).rows[0].state,
    "cancelled",
  );
  await validateCallHandoff(sibling.hash, other);
  const cascade = await call();
  await db.query("UPDATE households SET allow_workspace=false WHERE id=$1", [house]);
  await db.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
  assert.equal(await read(), ++revision);
  await assert.rejects(validateCallHandoff(hash, cascade));
  await assert.rejects(validateCallHandoff(sibling.hash, other));
  const revoked = await call();
  await change("permit_devices=false");
  await change("permit_devices=true");
  assert.equal(await pairedDevice(hash), null);
  await assert.rejects(validateCallHandoff(hash, revoked));
  console.log(
    "Passed device permission reductions, owner-only note streaming, transient toggles, scoped context, private drafts and quiet-hour drain.",
  );
} finally {
  await close();
}
