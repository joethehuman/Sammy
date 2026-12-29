import { createFixtureAccount } from "./fixtures/account.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { POST } from "../app/api/voice/dictate/route";
import { getAuth } from "../lib/auth";
import { db } from "../lib/db";
import { dictationMaxBytes } from "../lib/dictation";
import { scopedDb } from "../lib/db-scope";
import { pairedDevice } from "../server/family-voice";
import {
  reserveDeviceNote,
  submitDeviceNote,
  startDeviceCall,
  saveDeviceSpeech,
  endDeviceCall,
} from "../lib/device-conversation";
import { transcribeRecording } from "../lib/openai-dictation";
import { voicePreview } from "../lib/voice-preview";
import { cancelVoice } from "../lib/voice-turn";
import { deviceNote } from "../server/device-note";
import { devicePlayback } from "../server/device-playback";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  process.env.SAMMY_TEST_SIGNUP !== "1" ||
  !process.env.SAMMY_TEST_DB_OWNER
)
  throw new Error("Use a disposable Unix-socket database as described in docs/development/testing.md.");

process.env.FAMILY_VOICE_ENABLED = "1";
process.env.OPENAI_API_KEY = "offline";
process.env.DO_INFERENCE_API_KEY = "offline";
const schema = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
const household = randomUUID(),
  profile = randomUUID(),
  sibling = randomUUID(),
  quiet = randomUUID();
const audio = new Uint8Array(32_000).fill(6);
const origin = "http://localhost";
const decisions: string[] = [];
let sent = 0,
  returned = "  Can you help me draw a whale?  ";
let lastFile: File | undefined;
let providerStatus = 200;
let providerSeconds: number | undefined;
globalThis.fetch = async (url, init) => {
  if (String(url) === "https://inference.do-ai.run/v1/chat/completions") {
    const input = JSON.parse(String(init?.body));
    if (!input.stream)
      return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
    // A voice note uses the normal streaming decision path. The extra
    // intent API is reserved for managing a live call.
    decisions.push(JSON.parse(input.messages[1].content.split("\n")[0]).conversation.question);
    const content = JSON.stringify({ kind: "say", text: "Hello from the fixture." });
    const chunk = { choices: [{ delta: { content }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  assert.equal(url, "https://api.openai.com/v1/audio/transcriptions");
  sent++;
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer offline");
  assert.ok(init?.body instanceof FormData);
  assert.equal(init.body.get("model"), "gpt-transcribe");
  assert.deepEqual([...init.body.keys()], ["model", "file", "keywords[]"]);
  assert.deepEqual(init.body.getAll("keywords[]"), ["Sammy"]);
  lastFile = init.body.get("file") as File;
  const usage = providerSeconds ? { type: "duration", seconds: providerSeconds } : undefined;
  return Response.json({ text: returned, usage }, { status: providerStatus });
};

async function login(role: "owner" | "member", member: string | null) {
  const auth = getAuth().api,
    email = randomUUID() + "@example.test",
    password = randomUUID();
  const { user } = await createFixtureAccount({ email, password, name: "Voice fixture" });
  await schema.query("INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES($1,$2,$3,$4)", [
    household,
    user.id,
    role,
    member,
  ]);
  const session = await auth.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = session.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { cookie, userId: user.id };
}

function post(cookie: string, id: string, body = audio, headers: Record<string, string> = {}) {
  return POST(
    new Request(origin + "/api/voice/dictate?profile=" + id, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/octet-stream", ...headers },
      body,
    }),
  );
}

await schema.connect();
try {
  await schema.query("INSERT INTO households(id,allow_devices,allow_dictation) VALUES($1,true,true)", [
    household,
  ]);
  for (const id of [profile, sibling]) {
    await schema.query(
      "INSERT INTO profiles(id,name,household_id,conversation_mode) VALUES($1,$2,$3,'managed')",
      [id, "Voice " + id.slice(0, 8), household],
    );
  }
  await schema.query(
    `INSERT INTO profiles(id,name,household_id,conversation_mode,quiet_start,quiet_end)
    SELECT $1,'Quiet',$2,'managed',t - interval '1 hour',t + interval '1 hour'
    FROM (SELECT (now() AT TIME ZONE time_zone)::time AS t FROM households WHERE id=$2) h`,
    [quiet, household],
  );
  const { cookie: member } = await login("member", profile);
  const { cookie: admin, userId: adminId } = await login("owner", null);
  // The preview renderer is the only substitute. All requests check the
  // real household, permissions and epoch on the disposable database.
  let samples = 0;
  const preview = (
    cookie: string,
    id: string,
    { method = "POST", source = origin, speed = 100, revoke = false } = {},
  ) =>
    voicePreview(
      new Request(`${origin}/api/voice/preview?profile=${id}&voice=balanced&speed=${speed}`, {
        method,
        headers: { origin: source, cookie },
      }),
      async (voice, target, percentage) => {
        samples++;
        assert.deepEqual([voice, target, percentage], ["balanced", id, speed]);
        if (revoke) {
          await scopedDb(id, adminId).query("UPDATE profiles SET permit_devices=false WHERE id=$1", [id]);
          await scopedDb(id, adminId).query("UPDATE profiles SET permit_devices=true WHERE id=$1", [id]);
        }
        return Buffer.from(audio);
      },
    );
  assert.equal((await preview("", profile)).status, 401);
  assert.equal((await preview(member, sibling)).status, 404);
  assert.equal((await preview(admin, quiet)).status, 404);
  assert.equal((await preview(member, profile, { method: "GET" })).status, 405);
  assert.equal((await preview(member, profile, { source: "https://elsewhere.test" })).status, 403);
  assert.equal((await preview(member, profile, { speed: 110 })).status, 404);
  assert.equal((await preview(admin, profile, { speed: 200 })).status, 400);
  assert.equal(samples, 0);
  const sample = await preview(member, profile);
  assert.equal(sample.status, 200);
  assert.equal(sample.headers.get("cache-control"), "private, no-store");
  assert.equal(sample.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await sample.arrayBuffer()).subarray(44), Buffer.from(audio));
  assert.equal((await preview(admin, sibling, { speed: 110, revoke: true })).status, 403);
  for (let i = 0; i < 11; i++) assert.equal((await preview(admin, sibling, { speed: 110 })).status, 200);
  assert.equal((await preview(admin, sibling)).status, 429);
  assert.equal(samples, 13);
  assert.equal((await post("", profile)).status, 401);
  assert.equal((await post(member, sibling)).status, 404);
  assert.equal((await post(admin, randomUUID())).status, 404);
  assert.equal((await post(admin, quiet)).status, 403);
  assert.equal((await post(member, profile, audio, { origin: "https://elsewhere.test" })).status, 403);
  assert.equal((await post(member, profile, audio, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(member, profile, new Uint8Array(dictationMaxBytes + 2))).status, 413);
  assert.equal((await post(member, profile, new Uint8Array(32_000))).status, 422);
  assert.equal((await post(member, profile, audio.slice(1))).status, 422);
  assert.equal(sent, 0);
  const response = await post(member, profile);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { text: returned.trim() });
  assert.equal(lastFile?.type, "audio/wav");
  const wav = Buffer.from(await lastFile!.arrayBuffer());
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.deepEqual(wav.subarray(44), Buffer.from(audio));
  assert.equal((await post(admin, sibling, new Uint8Array(dictationMaxBytes).fill(1))).status, 200);
  returned = " ";
  assert.equal((await post(member, profile)).status, 422);
  providerStatus = 503;
  assert.equal((await post(member, profile)).status, 503);
  assert.equal(sent, 4, "Never retry a provider request automatically");
  assert.equal(
    (await schema.query("SELECT id FROM turns WHERE profile_id=ANY($1)", [[profile, sibling]])).rowCount,
    0,
  );
  // Pair a device to the same member. Two send signals must produce one transcription
  // and one voice turn. The only substitutes are the providers and speaker.
  const hash = randomBytes(32),
    id = randomUUID();
  const chat = (await schema.query("SELECT id FROM conversations WHERE is_main AND profile_id=$1", [profile]))
    .rows[0].id;
  await schema.query(
    `INSERT INTO voice_bindings(profile_id, conversation_id, token_hash, expires_at)
    VALUES ($1, $2, $3, now()+interval '1 hour')`,
    [profile, chat, hash],
  );
  providerStatus = 200;
  providerSeconds = 1.25;
  returned = "Say hello, Sammy.";
  const spoken: string[] = [];
  let finish!: (reason?: string) => void;
  const done = new Promise<string | undefined>((resolve) => {
    finish = resolve;
  });
  const note = deviceNote(
    {
      hash,
      id,
      profile,
      voice: "balanced",
      speed: 100,
      event: () => {},
      finish,
      playback: devicePlayback(
        () => {},
        () => {},
      ),
    },
    {
      reserveDeviceNote,
      cancelVoice,
      transcribeRecording,
      submitDeviceNote,
      renderNoteSpeech: async (text) => {
        spoken.push(text);
      },
    },
  );
  try {
    note.audio(Buffer.from(audio));
    note.send();
    note.send();
    assert.equal(await Promise.race([done, delay(15_000, "timeout", { ref: false })]), undefined);
  } finally {
    await note.stop();
  }
  assert.equal(sent, 5);
  assert.deepEqual(decisions, [returned]);
  assert.deepEqual(spoken, ["Hello from the fixture."]);
  assert.deepEqual(
    (
      await schema.query(
        `SELECT profile_id,conversation_id,voice_note,question FROM turns
    WHERE profile_id=ANY($1)`,
        [[profile, sibling]],
      )
    ).rows,
    [{ profile_id: profile, conversation_id: chat, voice_note: true, question: returned }],
  );
  // Usage writes run independently of the response.
  const metered = () =>
    schema.query(
      `SELECT profile_id,units,estimated_usd::float AS cost FROM profile_usage_events
    WHERE model='gpt-transcribe' AND profile_id=ANY($1) ORDER BY cost`,
      [[profile, sibling]],
    );
  let events = await metered();
  for (let i = 0; i < 30 && events.rows.length < 4; i++) {
    await delay(20);
    events = await metered();
  }
  assert.deepEqual(events.rows, [
    { profile_id: profile, units: { duration_ms: 1000 }, cost: 0.000075 },
    { profile_id: profile, units: { duration_ms: 1000 }, cost: 0.000075 },
    { profile_id: profile, units: { duration_ms: 1250 }, cost: 0.00009375 },
    { profile_id: sibling, units: { duration_ms: 90000 }, cost: 0.00675 },
  ]);
  // An admitted note and an already open call can settle after the boundary.
  // Neither a fresh action nor an unrelated call can borrow that admission.
  const call = randomUUID(),
    segment = randomUUID(),
    recording = randomUUID();
  await startDeviceCall(hash, call);
  await saveDeviceSpeech(hash, call, segment, "assistant", "Here", "streaming");
  assert.equal(await reserveDeviceNote(hash, recording), 201);
  const owner = (
    await schema.query("SELECT user_id FROM memberships WHERE role='owner' AND household_id=$1", [household])
  ).rows[0].user_id;
  const controls = scopedDb(profile, owner);
  await controls.query("UPDATE profiles SET permit_dictation=false WHERE id=$1", [profile]);
  assert.equal((await post(member, profile)).status, 403);
  await controls.query("UPDATE profiles SET permit_dictation=true WHERE id=$1", [profile]);
  const {
    rows: [schedule],
  } = await controls.query(
    `UPDATE profiles SET quiet_start=t-interval '1 hour', quiet_end=t+interval '1 hour'
    FROM (SELECT (now() AT TIME ZONE time_zone)::time AS t FROM households WHERE id=$2) h WHERE id=$1
    RETURNING to_char(quiet_end,'FMHH12:MI AM') AS resumes`,
    [profile, household],
  );
  const device = await pairedDevice(hash);
  assert.ok(device?.quiet && device.quietChange && device.quietChange > Date.now());
  assert.equal(device.resumes, schedule.resumes);
  assert.equal((await post(member, profile)).status, 403);
  assert.equal(await reserveDeviceNote(hash, randomUUID()), 403);
  await assert.rejects(startDeviceCall(hash, randomUUID()), /access expired/);
  await controls.query("SELECT public.sammy_expire_device_calls()");
  await saveDeviceSpeech(hash, call, segment, "assistant", "Here it is.", "complete");
  await endDeviceCall(hash, call, "quiet_hours");
  await saveDeviceSpeech(hash, call, segment, "assistant", "", "withdrawn");
  assert.deepEqual(
    (await schema.query("SELECT state, body FROM device_call_messages WHERE id=$1", [segment])).rows,
    [{ state: "withdrawn", body: "Response removed." }],
  );
  assert.equal(
    await submitDeviceNote(hash, recording, returned, AbortSignal.timeout(10_000)),
    "Hello from the fixture.",
  );
  assert.deepEqual(decisions, [returned, returned]);
  assert.equal(
    (
      await schema.query("SELECT count(*)::int AS n FROM turns WHERE profile_id=$1 AND status='complete'", [
        profile,
      ])
    ).rows[0].n,
    2,
  );
  assert.equal(
    (await scopedDb(sibling, owner).query("SELECT quiet FROM public.sammy_quiet_window()")).rows[0].quiet,
    false,
  );
  console.log("Bedtime stops new actions while an admitted note, active speech and a later withdrawal finish.");
  console.log("Web dictation access, clip limits, draft isolation, paired note delivery and usage passed.");
} finally {
  await schema.query("DELETE FROM households WHERE id=$1", [household]);
  await schema.end();
  await db.end();
}
