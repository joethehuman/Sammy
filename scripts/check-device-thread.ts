import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { fictionalProjectSettings } from "./fixtures/services";
import { db } from "../lib/db";
import { scopedDb } from "../lib/db-scope";
import {
  deviceContext,
  endDeviceCall,
  reserveDeviceNote,
  saveDeviceSpeech,
  startDeviceCall,
} from "../lib/device-conversation";
import { finishTranscription, voiceTokenHash } from "../lib/voice-turn";
import { GET as appearance } from "../app/api/device/avatar/route";

if (process.env.DATABASE_URL || !process.env.PGHOST?.startsWith("/") || !process.env.SAMMY_TEST_DB_OWNER)
  throw new Error("Run only against a disposable Unix-socket Postgres fixture");
globalThis.fetch = async () => {
  throw new Error("Offline fixture");
};
fictionalProjectSettings();
const owner = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await owner.connect();
const household = randomUUID();
async function fixture(name: string, window?: "now" | "later") {
  const profile = randomUUID(),
    token = randomBytes(32).toString("base64url"),
    hash = voiceTokenHash(token);
  await owner.query(
    `INSERT INTO profiles(id,name,household_id,conversation_mode,voice_preset,quiet_start,quiet_end)
    SELECT $1,$2,$3,'managed',$4,
      (local_time + $5::interval)::time, (local_time + $6::interval)::time
    FROM (SELECT now() AT TIME ZONE time_zone AS local_time FROM households WHERE id=$3) h`,
    [
      profile,
      name,
      household,
      window ? "af_nova" : "balanced",
      window === "now" ? "-1 hour" : window ? "1 hour" : null,
      window ? "2 hours" : null,
    ],
  );
  const {
    rows: [{ id: thread }],
  } = await owner.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]);
  await owner.query(
    "INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [profile, thread, hash],
  );
  return { hash, profile, thread, token };
}
try {
  await owner.query("INSERT INTO households(id,allow_devices,allow_workspace) VALUES($1,true,true)", [
    household,
  ]);
  const a = await fixture("First"),
    b = await fixture("Second");
  const read = (token: string, path = "?alerts=1") =>
    appearance(
      new Request("http://device.test/api/device/avatar" + path, {
        headers: { Authorization: "Bearer " + token },
      }),
    );
  assert.equal((await read(randomBytes(32).toString("base64url"))).status, 404);
  const sync = await (await read(a.token)).json();
  assert.equal(await (await read(a.token, "")).text(), sync.avatar);
  assert.equal(sync.feedbackVoice, "marin");
  assert.equal(sync.quietInMs, 0);
  assert.equal(sync.pollMs, 15_000);
  const bedtime = await (await read((await fixture("Bedtime", "now")).token)).json();
  assert.equal(bedtime.feedbackVoice, "sage");
  assert.equal(bedtime.quiet, true);
  assert.equal(bedtime.quietInMs, 0);
  const later = await (await read((await fixture("Later", "later")).token)).json();
  assert.equal(later.quiet, false);
  assert.ok(Math.abs(later.quietInMs - 3_600_000) < 10_000);
  const call = randomUUID(),
    message = randomUUID(),
    other = randomUUID();
  await startDeviceCall(a.hash, call);
  await assert.rejects(startDeviceCall(a.hash, call));
  await assert.rejects(startDeviceCall(b.hash, call));
  await assert.rejects(saveDeviceSpeech(b.hash, call, message, "assistant", "other household", "complete"));
  await saveDeviceSpeech(a.hash, call, message, "assistant", "the current answer", "streaming");
  await saveDeviceSpeech(a.hash, call, message, "assistant", "the", "streaming");
  assert.equal(
    (await owner.query("SELECT body FROM device_call_messages WHERE id=$1", [message])).rows[0].body,
    "the current answer",
  );
  await saveDeviceSpeech(a.hash, call, message, "assistant", "the current answer", "complete");
  assert.match(await deviceContext(a.hash), /the current answer/);
  assert.doesNotMatch(await deviceContext(b.hash), /the current answer/);
  await saveDeviceSpeech(a.hash, call, message, "assistant", "", "withdrawn");
  await saveDeviceSpeech(a.hash, call, message, "assistant", "late provider replay", "complete");
  assert.doesNotMatch(await deviceContext(a.hash), /the current answer|late provider replay/);
  await saveDeviceSpeech(a.hash, call, other, "assistant", "unreviewed text", "streaming");
  await endDeviceCall(a.hash, call, "disconnected");
  assert.deepEqual(
    (
      await scopedDb(a.profile).query("SELECT DISTINCT body,state FROM device_call_messages WHERE call_id=$1", [
        call,
      ])
    ).rows,
    [{ body: "Response removed.", state: "withdrawn" }],
  );
  assert.equal((await scopedDb(b.profile).query("SELECT id FROM device_call_messages")).rowCount, 0);
  await assert.rejects(startDeviceCall(a.hash, call));
  const expired = randomUUID(),
    partial = randomUUID();
  await startDeviceCall(a.hash, expired);
  await saveDeviceSpeech(a.hash, expired, partial, "assistant", "still under review", "streaming");
  await owner.query("UPDATE device_calls SET lease_until=now()-interval '1 second' WHERE id=$1", [expired]);
  await db.query("SELECT public.sammy_expire_device_calls()");
  const {
    rows: [expiredRow],
  } = await owner.query(
    `SELECT m.state,m.body,c.end_reason FROM device_calls c
     JOIN device_call_messages m ON m.call_id=c.id WHERE c.id=$1`,
    [expired],
  );
  assert.deepEqual(expiredRow, { state: "withdrawn", body: "Response removed.", end_reason: "expired" });
  const project = randomUUID(),
    fileTurn = randomUUID();
  await owner.query(
    "INSERT INTO conversations(id,profile_id,is_main,project_title) VALUES($1,$2,false,'Fixture workshop')",
    [project, a.profile],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,family_display_answer,session_id)
     VALUES($1,$2,$3,0,'Make a guide','complete','Here it is','Here it is','fixture')`,
    [fileTurn, a.profile, project],
  );
  for (const approved of [false, true]) {
    const name = approved ? "final-guide.txt" : "unapproved-file.txt";
    await owner.query(
      `INSERT INTO chat_files(id,profile_id,turn_id,name,family_display_name,content,output,family_preview_approved)
      VALUES ($1,$2,$3,$4,$4,$5,true,$6)`,
      [randomUUID(), a.profile, fileTurn, name, Buffer.from("example"), approved],
    );
  }
  const context = await deviceContext(a.hash);
  assert.match(context, /final-guide.txt/);
  assert.doesNotMatch(context, /unapproved-file/);
  assert.doesNotMatch(await deviceContext(b.hash), /final-guide|Fixture workshop/);
  const note = randomUUID();
  assert.equal(await reserveDeviceNote(a.hash, note), 201);
  assert.equal(await reserveDeviceNote(a.hash, note), 202);
  const turn = await finishTranscription(a.hash, note, "Fixture message", false, true);
  assert.ok(turn.managedId);
  const {
    rows: [row],
  } = await owner.query("SELECT voice_note,conversation_id FROM turns WHERE id=$1", [turn.managedId]);
  assert.equal(row.voice_note, true);
  assert.equal(row.conversation_id, a.thread);
  console.log(
    "Device thread, profile isolation, restart cleanup, terminal withdrawal and note deduplication passed",
  );
} finally {
  await owner.query("DELETE FROM households WHERE id=$1", [household]);
  await owner.end();
  await db.end();
}
