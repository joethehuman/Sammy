// Matched local response paths. Real restricted Postgres, browser dispatcher,
// SSE, note and call handlers and paced playback. Deterministic providers only.
// Run the short sample with pnpm run check:database --latency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { memoryHousehold } from "./fixtures/memory-household";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { GET as stream } from "../app/api/conversations/stream/route";
import { turnSettled } from "../lib/turn-preview";
import { sammyPersonality } from "../lib/family-context";
import { deviceCall } from "../server/device-call";
import { deviceNote } from "../server/device-note";
import { devicePlayback } from "../server/device-playback";
import {
  startDeviceCall,
  endDeviceCall,
  saveDeviceSpeech,
  deviceContext,
  delegateDeviceCall,
  reserveDeviceNote,
  submitDeviceNote,
} from "../lib/device-conversation";
import { cancelVoice } from "../lib/voice-turn";
import type { LiveCallbacks } from "../server/sammy-live-provider";

const args = process.argv.slice(2);
const pairs = Number(args.find((a) => a.startsWith("--pairs="))?.slice(8) ?? 24);
assert.ok(Number.isInteger(pairs) && pairs > 0 && pairs <= 100);
const history = Number(args.find((a) => a.startsWith("--history="))?.slice(10) ?? 1000);
assert.ok(Number.isInteger(history) && history >= 0 && history <= 10000);
const modes = ["disabled", "stopped", "active", "backlog", "stalled"];
const selected = args.find((a) => a.startsWith("--mode="))?.slice(7);
if (selected) assert.ok(modes.includes(selected));
const { owner, member, close } = await memoryHousehold();
const memoryWorker = await import("../lib/memory-worker");
const browserWorker = startBrowserTurnWorker();
const now = () => performance.now();
const prefix = "Moonlight is reflected sunlight.";
const question = "Why is the moon bright?";
const follow = "Does it shine during the day too?";
const providerDelay = 18;
let bytes = 0,
  entry = 0,
  modelRequests = 0;
function latch<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
async function until(check: () => boolean) {
  const end = now() + 4000;
  while (!check()) {
    if (now() > end) throw new Error("Fixture timed out");
    await delay(2);
  }
}
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const input = JSON.parse(String(init?.body));
  if (!input.stream) {
    assert.notEqual(input.response_format?.type, "json_object", "unexpected extra reasoning on the reply path");
    await delay(2);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }] });
  }
  entry = now();
  bytes = Buffer.byteLength(JSON.stringify(input.messages));
  modelRequests++;
  const event = (content: string, done = false) =>
    new TextEncoder().encode(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content }, finish_reason: done ? "stop" : null }] }) +
        "\n\n",
    );
  return new Response(
    new ReadableStream({
      async start(controller) {
        await delay(providerDelay);
        controller.enqueue(event('{"kind":"say","text":"' + prefix));
        await delay(83);
        controller.enqueue(event(' The moon reflects light."}', true));
        controller.close();
      },
    }),
  );
};
type Member = Awaited<ReturnType<typeof member>>;
type Measurement = {
  first: number;
  complete: number;
  gap?: number;
  startup?: number;
  dispatch?: number;
  prompt?: number;
  ready?: number;
  tail?: number;
  preview?: number;
};
async function web(a: Member, question: string): Promise<Measurement> {
  const id = randomUUID(),
    form = new FormData();
  form.set("turn", id);
  form.set("conversation", a.thread);
  form.set("question", question);
  const url =
    "http://localhost/api/conversations/stream?" +
    new URLSearchParams({ profile: a.profile, conversation: a.thread, turn: id });
  const callbacks: Promise<unknown>[] = [];
  let first = 0,
    preview = 0;
  const wake = () => {
    if (!preview) preview = now();
  };
  turnSettled.on(id, wake);
  const started = now();
  try {
    const sent = await sendBrowserTurn(form, a.user, a.profile, (cb) => {
      assert.equal(typeof cb, "function");
      if (typeof cb === "function") callbacks.push(Promise.resolve(cb()));
    });
    assert.equal(sent.accepted?.status, "running");
    const ready = now();
    const response = await stream(new Request(url, { headers: a.headers, signal: AbortSignal.timeout(6000) }));
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    let settled = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const text = new TextDecoder().decode(part.value);
      if (!first && text.includes(prefix)) first = now();
      if (text.includes("event: settled")) {
        assert.ok(text.includes(prefix));
        settled = now();
      }
    }
    assert.ok(first && preview && first < settled, "first SSE text arrived before completion");
    await Promise.all(callbacks);
    return {
      first: first - started,
      complete: settled - started,
      ready: ready - started,
      preview: preview - started,
      dispatch: entry - started,
      prompt: bytes,
    };
  } finally {
    turnSettled.off(id, wake);
  }
}
function paced() {
  const frames: number[] = [];
  const playback = devicePlayback(
    () => {},
    (frame) => {
      if (frame.readInt16LE(0) !== 0) frames.push(now());
    },
  );
  function measure(started: number) {
    assert.ok(frames.length >= 4, "complete non-silent frames must reach the transport");
    const gap = Math.max(...frames.slice(1).map((t, i) => t - frames[i]));
    return { first: frames[0] - started, gap, complete: frames.at(-1)! - started };
  }
  return { frames, playback, measure };
}
const audio = Buffer.alloc(1280, 4);
async function note(a: Member, question: string): Promise<Measurement> {
  const done = latch<string | undefined>();
  const { playback, measure } = paced();
  let ended = 0;
  const note = deviceNote(
    {
      id: randomUUID(),
      profile: a.profile,
      hash: a.hash,
      voice: "balanced",
      speed: 100,
      playback,
      event: (event, data) => {
        if (event === "note.done") assert.equal(data, undefined);
      },
      finish: (reason) => {
        ended = now();
        done.resolve(reason);
      },
    },
    {
      reserveDeviceNote,
      submitDeviceNote,
      cancelVoice,
      transcribeRecording: async () => {
        await delay(8);
        return question;
      },
      renderNoteSpeech: async (_text, _voice, _signal, _speed, deliver) => {
        await delay(6);
        await deliver(Buffer.alloc(4 * audio.length, 4));
      },
    },
  );
  for (let i = 0; i < 12; i++) note.audio(audio);
  const started = now();
  note.send();
  try {
    assert.equal(await done.promise, undefined);
    return { ...measure(started), complete: ended - started, dispatch: entry - started, prompt: bytes };
  } finally {
    await note.stop();
  }
}
async function livePair(a: Member): Promise<Measurement[]> {
  let failed: string | undefined;
  const connected = latch<LiveCallbacks>();
  const { playback, frames, measure } = paced();
  const start = now();
  let size = 0;
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: a.profile,
      hash: a.hash,
      voice: "balanced",
      speed: 100,
      playback,
      event: () => {},
      finish: (reason) => {
        failed = reason ?? "closed";
      },
    },
    {
      startDeviceCall,
      endDeviceCall,
      saveDeviceSpeech,
      deviceContext,
      delegateDeviceCall,
      sammyPersonality,
      reviewStreamingReply: async () => {
        await delay(2);
        return "allowed";
      },
      openAISpeech: async () => null,
      connectLive: (payload, callbacks) => {
        size = Buffer.byteLength(JSON.stringify(payload));
        connected.resolve(callbacks);
        return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  const results: Measurement[] = [];
  try {
    await until(() => size > 0 || !!failed);
    assert.equal(failed, undefined);
    const provider = await connected.promise;
    provider.ready();
    const startup = now() - start;
    for (let i = 0; i < 2; i++) {
      frames.length = 0;
      call.audio(audio);
      const started = now(),
        offset = 1500 + i * 2200;
      provider.transcript("user", i ? follow : question, offset, offset + 300);
      await delay(providerDelay);
      provider.transcript("assistant", prefix, offset + 400, offset + 1000);
      provider.audio(Buffer.alloc(4 * audio.length, 4));
      provider.audio(Buffer.alloc(15360));
      await until(() => frames.length >= 4 && !playback.busy);
      assert.equal(frames.length, 4);
      const observed = measure(started);
      results.push({
        ...observed,
        ...(!i && { startup, prompt: size }),
        tail: now() - started - observed.complete,
      });
      assert.equal(failed, undefined);
    }
  } finally {
    await call.stop("ended");
  }
  return results;
}
function summary(rows: Measurement[]) {
  const all = Array.from(new Set(rows.flatMap((row) => Object.keys(row)))) as (keyof Measurement)[];
  const round = (n: number) => Number(n.toFixed(2));
  return Object.fromEntries(
    all.map((key) => {
      const values = rows
        .map((row) => row[key])
        .filter((v) => v !== undefined)
        .sort((a, b) => a - b);
      return [
        key,
        {
          n: values.length,
          median: round(
            (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2,
          ),
          p95: round(values[Math.ceil(values.length * 0.95) - 1]),
          max: round(values.at(-1)!),
        },
      ];
    }),
  );
}
async function bench(mode: string) {
  const a = await member(mode !== "disabled"),
    other = randomUUID();
  const { profile } = a;
  const rows: Record<string, Measurement[]> = { web: [], note: [], live: [] };
  const stop = latch(),
    reviewing = latch();
  let held: Promise<number | undefined> | undefined,
    processed = 0,
    reviewed = 0;
  await owner.query("INSERT INTO conversations(id,profile_id,chat_title) VALUES($1,$2,'Background')", [
    other,
    profile,
  ]);
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,source)
     SELECT $1,'I enjoy activity number '||i||'.','automatic' FROM generate_series(1,500) i`,
    [profile],
  );
  await owner.query("UPDATE profiles SET automatic_memory_after=now()-interval '2 days' WHERE id=$1", [
    profile,
  ]);
  async function seed(n: number) {
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,family_display_question,
        status,answer,family_display_answer,context_revision,created_at)
      SELECT gen_random_uuid(),$1,$2,'bench','My pet is Mica.','My pet is Mica.','complete','OK.','OK.',0,
        now()-interval '3 hours'+i*interval '1 second' FROM generate_series(1,$3::integer) i`,
      [profile, other, n],
    );
  }
  async function work(hold = false) {
    const result = await memoryWorker.processMemory(AbortSignal.timeout(600000), {
      extractMemory: async (_p, _m, input) => {
        assert.equal(_p, profile);
        processed++;
        await delay(45);
        const index = input.messages.findIndex((m) => m.fresh && m.body === "My pet is Mica.");
        if (index < 0) return { changes: [] };
        const fact = input.facts.findIndex((f) => f.text === "My pet is Mica.");
        return {
          changes: [
            {
              operation: fact < 0 ? "add" : "reinforce",
              ...(fact >= 0 && { target: fact + 1 }),
              text: "My pet is Mica.",
              topic: "people",
              terms: "pet Mica",
              evidence: [{ message: index + 1, quote: "My pet is Mica." }],
            },
          ],
        };
      },
      reviewMemory: async (_p, _m, _input, changes) => {
        reviewed++;
        if (hold) {
          reviewing.resolve();
          await stop.promise;
        } else await delay(75);
        return changes;
      },
    });
    return result;
  }
  const requestsBefore = modelRequests;
  try {
    // Match record counts across variants. A backlog differs only in
    // eligibility for processing, never in the amount of conversation data.
    if (history) await seed(history);
    if (mode !== "backlog" && mode !== "disabled")
      await owner.query("UPDATE turns SET memory_done=true WHERE profile_id=$1 AND conversation_id=$2", [
        profile,
        other,
      ]);
    if (mode === "backlog") assert.ok(history >= (pairs + 2) * 15);
    await owner.query(
      "ANALYZE turns; ANALYZE conversations; ANALYZE family_memories; ANALYZE chat_files; ANALYZE family_items",
    );
    if (mode === "stalled") {
      await seed(1);
      held = work(true);
      await Promise.race([reviewing.promise, held.then(() => assert.fail("worker not stalled"))]);
    }
    for (let i = -2; i < pairs; i++) {
      if (i % 8 === 0)
        await owner.query(
          "UPDATE voice_attempts SET created_at=now()-interval '5 minutes' WHERE binding_id=$1",
          [a.binding],
        );
      for (const surface of ["web", "note", "live"] as const) {
        if (mode === "active") await seed(1);
        const task = mode === "active" || mode === "backlog" || mode === "disabled" ? work() : undefined;
        const pair =
          surface === "live"
            ? await livePair(a)
            : surface === "web"
              ? [await web(a, question), await web(a, follow)]
              : [await note(a, question), await note(a, follow)];
        await task;
        if (i >= 0) rows[surface].push(...pair);
        // Synthetic traffic is much faster than a conversation. Keep the
        // controlled backlog on the same profile but out of recent dialogue.
        await owner.query("UPDATE turns SET memory_done=true WHERE conversation_id=$1 AND NOT memory_done", [
          a.thread,
        ]);
        await owner.query(
          "UPDATE device_call_messages SET memory_done=true WHERE call_id IN (SELECT id FROM device_calls WHERE profile_id=$1) AND NOT memory_done",
          [profile],
        );
      }
    }
    assert.equal(modelRequests - requestsBefore, (pairs + 2) * 4);
    if (mode === "active" || mode === "backlog") assert.equal(reviewed, (pairs + 2) * 3);
    if (mode === "disabled") assert.equal(processed, 0);
    if (held) {
      assert.equal(
        (
          await owner.query("SELECT FROM family_memories WHERE profile_id=$1 AND text='My pet is Mica.'", [
            profile,
          ])
        ).rowCount,
        0,
      );
      stop.resolve();
      const late = await held;
      if (late === 0) {
        // A long benchmark can outlast the original worker lease. Only a
        // successor can commit in this case.
        const expired = await owner.query(
          "SELECT FROM turns WHERE conversation_id=$1 AND NOT memory_done AND memory_due<=now() AND memory_attempt=1",
          [other],
        );
        assert.equal(expired.rowCount, 1);
        assert.equal(await work(), 1);
      } else assert.equal(late, 1);
      assert.equal(
        (
          await owner.query("SELECT FROM family_memories WHERE profile_id=$1 AND text='My pet is Mica.'", [
            profile,
          ])
        ).rowCount,
        1,
      );
    }
    for (const [surface, samples] of Object.entries(rows)) {
      console.log(
        JSON.stringify({
          result: "timing",
          mode,
          surface,
          history,
          processed,
          reviewed,
          all: summary(samples),
          follow: summary(samples.filter((_, i) => i % 2 === 1)),
        }),
      );
      console.log(JSON.stringify({ result: "samples", mode, surface, history, samples }));
    }
  } finally {
    stop.resolve();
    await held;
    await owner.query("UPDATE turns SET memory_done=true WHERE profile_id=$1", [profile]);
  }
}
try {
  for (const mode of modes) if (!selected || mode === selected) await bench(mode);
} finally {
  await browserWorker.stop();
  await close();
}
