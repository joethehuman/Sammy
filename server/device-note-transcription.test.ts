import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { db } from "../lib/db";
import { upstreamPcm } from "../lib/realtime-conversation";
import { deviceNote, DEVICE_NOTE_MAX_BYTES } from "./device-note";
import { openNoteTranscription } from "./device-note-transcription";
import { devicePlayback } from "./device-playback";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ack = { type: "input_audio_buffer.committed", item_id: "item_test" };
const final = {
  type: "conversation.item.input_audio_transcription.completed",
  item_id: ack.item_id,
  content_index: 0,
  transcript: "Seven. Actually eight.",
};

async function provider(
  t: TestContext,
  onCommit: (send: (value: object) => void, close: () => void) => void,
  update = true,
) {
  const saved = { key: process.env.OPENAI_API_KEY, mode: process.env.SAMMY_NOTE_TRANSCRIPTION };
  process.env.OPENAI_API_KEY = "offline";
  process.env.SAMMY_NOTE_TRANSCRIPTION = "live";
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
    if (saved.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved.key;
    if (saved.mode === undefined) delete process.env.SAMMY_NOTE_TRANSCRIPTION;
    else process.env.SAMMY_NOTE_TRANSCRIPTION = saved.mode;
  });
  const costs: unknown[][] = [],
    logs: string[] = [];
  t.mock.method(console, "info", (entry: string) => logs.push(entry));
  t.mock.method(db, "connect", async () => ({
    async query(sql: string, values?: unknown[]) {
      if (sql.includes("INSERT INTO profile_usage_events")) costs.push(values!);
      return { rows: [{ restricted: true }] };
    },
    release() {},
  }));
  const counts = { requests: 0, connections: 0, commits: 0 };
  t.mock.method(https, "request", (options: https.RequestOptions) => {
    counts.requests++;
    assert.equal(options.host, "api.openai.com");
    assert.equal(options.path, "/v1/realtime?intent=transcription");
    assert.ok(
      !Object.keys(options.headers ?? {}).some((key) => key.toLowerCase() === "openai-safety-identifier"),
    );
    return http.request({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      path: options.path,
      headers: options.headers,
    });
  });
  const ready = deferred(),
    started = deferred(),
    committed = deferred(),
    closed = deferred();
  const audio: Buffer[] = [];
  server.on("connection", (ws) => {
    counts.connections++;
    ws.once("close", () => closed.resolve());
    const send = (event: object) => ws.send(JSON.stringify(event));
    send({ type: "session.created" });
    ws.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        assert.deepEqual(event.session, {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24000 },
              turn_detection: null,
              transcription: { model: "gpt-live-transcribe", keywords: ["Sammy"], delay: "low" },
            },
          },
        });
        if (update) send({ type: "session.updated", session: event.session });
        ready.resolve();
      } else if (event.type === "input_audio_buffer.append") {
        assert.ok(update);
        audio.push(Buffer.from(event.audio, "base64"));
        if (audio.length === 1) {
          send({
            type: "conversation.item.input_audio_transcription.delta",
            item_id: ack.item_id,
            delta: "Set it to seven.",
          });
          started.resolve();
        }
      } else {
        assert.deepEqual(event, { type: "input_audio_buffer.commit" });
        counts.commits++;
        committed.resolve();
        onCommit(send, () => ws.terminate());
      }
    });
  });
  return {
    ready,
    started,
    committed,
    closed,
    audio,
    costs,
    logs,
    counts,
    push(event: object) {
      for (const ws of server.clients) ws.send(JSON.stringify(event));
    },
  };
}

function recording(
  reserve = Promise.resolve(201),
  quiet = new AbortController(),
  stream: AbortController | null = new AbortController(),
) {
  const submitted: string[] = [],
    uploads: Buffer[] = [],
    spoken: string[] = [];
  const finished = deferred<string | undefined>(),
    profile = randomUUID();
  const note = deviceNote(
    {
      id: randomUUID(),
      profile,
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      quiet: quiet.signal,
      noteStream: stream?.signal,
      playback: devicePlayback(
        () => {},
        () => {},
      ),
      event: () => {},
      finish: finished.resolve,
    },
    {
      reserveDeviceNote: async () => (await reserve) as 201 | 202 | 403 | 409,
      cancelVoice: async () => ({ status: 204 }),
      openNoteTranscription,
      transcribeRecording: async (pcm, owner) => {
        assert.equal(owner, profile);
        uploads.push(Buffer.from(pcm));
        return "Fallback transcript.";
      },
      submitDeviceNote: async (_hash, _id, text, _signal, _preview, _declined, _game, accepted) => {
        submitted.push(text);
        accepted!();
        return "A helpful answer.";
      },
      renderNoteSpeech: async (text) => {
        spoken.push(text);
      },
    },
  );
  return { note, finished, profile, quiet, submitted, uploads, spoken };
}

for (const reverse of [false, true])
  test(
    "live note accepts only one matched final after release, reverse order " + reverse,
    { timeout: 5000 },
    async (t) => {
      const providerFinal = { ...final, usage: { type: "duration", seconds: 1.5 } };
      const peer = await provider(t, (send) => {
        for (const event of reverse ? [providerFinal, ack] : [ack, providerFinal]) send(event);
      });
      const reservation = deferred<number>();
      const { note, finished, profile, submitted, uploads, spoken } = recording(reservation.promise);
      t.after(() => note.stop());
      const pcm = Buffer.alloc(32_000);
      for (let i = 0; i < 16_000; i++) pcm.writeInt16LE(i - 8000, i * 2);
      note.audio(pcm.subarray(0, 6802));
      await tick();
      assert.equal(peer.counts.connections, 0);
      reservation.resolve(201);
      await peer.started.promise;
      note.audio(pcm.subarray(6802, 19004));
      await tick();
      assert.equal(peer.counts.commits, 0);
      assert.deepEqual([submitted, uploads, spoken], [[], [], []]);
      note.audio(pcm.subarray(19004, 31360));
      note.audio(pcm.subarray(31360));
      note.send();
      note.send();
      assert.equal(await finished.promise, undefined);
      await peer.closed.promise;
      assert.deepEqual(peer.counts, { requests: 1, connections: 1, commits: 1 });
      assert.ok(peer.audio.every((frame) => frame.length >= 960));
      assert.deepEqual(Buffer.concat(peer.audio), upstreamPcm(pcm));
      assert.deepEqual(submitted, [final.transcript]);
      assert.deepEqual(uploads, []);
      assert.deepEqual(spoken, ["A helpful answer."]);
      assert.deepEqual(peer.costs, [
        [profile, "openai:item_test", "openai", "gpt-live-transcribe", '{"duration_ms":1500}', 0.000425],
      ]);
      assert.doesNotMatch(peer.logs.join(" "), /seven|eight|helpful|offline/i);
    },
  );

for (const failure of ["mismatch", "provider", "closed", "timeout", "bad_part"]) {
  test(
    "released note survives " + failure + " with one complete file fallback",
    { timeout: 8000 },
    async (t) => {
      const peer = await provider(t, (send, close) => {
        if (failure === "timeout") return;
        if (failure === "closed") return close();
        if (failure === "provider")
          return send({ type: "error", error: { code: "rate_limit_exceeded", message: "Secret text." } });
        send(ack);
        send(failure === "bad_part" ? { ...final, content_index: 1 } : { ...final, item_id: "other" });
      });
      const { note, finished, submitted, uploads } = recording();
      t.after(() => note.stop());
      const pcm = Buffer.alloc(8000, 17);
      note.audio(pcm);
      await peer.started.promise;
      note.audio(Buffer.alloc(640, 4));
      note.send();
      note.send();
      await peer.committed.promise;
      assert.equal(await finished.promise, undefined);
      assert.deepEqual(uploads, [Buffer.concat([pcm, Buffer.alloc(640, 4)])]);
      assert.deepEqual(submitted, ["Fallback transcript."]);
      assert.equal(peer.counts.commits, 1);
      assert.doesNotMatch(peer.logs.join(" "), /Secret text|seven|eight/);
      if (failure === "provider") assert.match(peer.logs.join(" "), /rate_limit_exceeded/);
    },
  );
}

for (const early of ["wrong_rate", "unexpected_vad", "early_final", "early_commit"]) {
  test(
    "unexpected provider state during recording waits for release and uses the entire file: " + early,
    { timeout: 3000 },
    async (t) => {
      const setup = early === "wrong_rate" || early === "unexpected_vad";
      const peer = await provider(t, () => assert.fail(), !setup);
      const { note, finished, uploads, submitted } = recording();
      t.after(() => note.stop());
      const begin = Buffer.alloc(8000, 3),
        tail = Buffer.alloc(640, 5);
      note.audio(begin);
      if (setup) {
        await peer.ready.promise;
        peer.push({
          type: "session.updated",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: early === "wrong_rate" ? 16000 : 24000 },
                turn_detection: early === "unexpected_vad" ? { type: "server_vad" } : null,
                transcription: { model: "gpt-live-transcribe" },
              },
            },
          },
        });
      } else {
        await peer.started.promise;
        peer.push(early === "early_final" ? final : ack);
      }
      await peer.closed.promise;
      assert.equal(peer.counts.commits, 0);
      if (setup) assert.equal(peer.audio.length, 0);
      assert.deepEqual([uploads, submitted], [[], []]);
      note.audio(tail);
      note.send();
      assert.equal(await finished.promise, undefined);
      assert.deepEqual(uploads, [Buffer.concat([begin, tail])]);
      assert.deepEqual(submitted, ["Fallback transcript."]);
    },
  );
}

test("a slow setup cannot delay a released note or upload twice", { timeout: 3000 }, async (t) => {
  const peer = await provider(t, () => assert.fail(), false);
  const { note, finished, uploads } = recording();
  t.after(() => note.stop());
  const pcm = Buffer.alloc(8000, 1);
  note.audio(pcm);
  await peer.ready.promise;
  note.send();
  await finished.promise;
  assert.deepEqual(uploads, [pcm]);
  assert.deepEqual(peer.audio, []);
  assert.deepEqual(peer.costs, []);
});

test(
  "duplicate, denied, cancelled, silent and short recordings do not reach either provider",
  { timeout: 3000 },
  async (t) => {
    const peer = await provider(t, () => assert.fail());
    for (const status of [202, 403, 409]) {
      const { note, uploads, submitted } = recording(Promise.resolve(status));
      note.audio(Buffer.alloc(32_000, 5));
      await tick();
      note.send();
      await tick();
      await note.stop();
      assert.deepEqual([uploads, submitted], [[], []]);
    }
    for (const pcm of [Buffer.alloc(16000), Buffer.alloc(60, 3)]) {
      const { note, finished, uploads } = recording();
      note.audio(pcm);
      await tick();
      note.send();
      assert.equal(await finished.promise, "no_speech");
      await note.stop();
      assert.deepEqual(uploads, []);
    }
    const pending = deferred<number>();
    const { note } = recording(pending.promise);
    note.audio(Buffer.alloc(16000, 2));
    const stopped = note.stop();
    pending.resolve(201);
    await stopped;
    await tick();
    assert.equal(peer.counts.connections, 0);
  },
);

for (const when of ["recording", "released", "quiet"]) {
  test(
    "stopping a live note while " + when + " discards partial transcripts and never retries",
    { timeout: 3000 },
    async (t) => {
      const peer = await provider(t, () => {});
      const { note, finished, quiet, uploads, submitted, spoken } = recording();
      note.audio(Buffer.alloc(16000, 4));
      await peer.started.promise;
      if (when === "released") {
        note.send();
        await peer.committed.promise;
      }
      if (when === "quiet") {
        quiet.abort();
        assert.equal(await finished.promise, "quiet_hours");
      }
      await note.stop(when === "quiet" ? "quiet_hours" : "disconnected");
      await peer.closed.promise;
      await tick();
      assert.equal(peer.counts.commits, when === "released" ? 1 : 0);
      assert.deepEqual([uploads, submitted, spoken], [[], [], []]);
      assert.equal(peer.costs.length, 1);
      assert.equal(peer.costs[0][3], "gpt-live-transcribe");
    },
  );
}

test("a released stream can finish in chat after quiet hours without speech", { timeout: 3000 }, async (t) => {
  const { note, finished, quiet, uploads, submitted, spoken } = recording();
  const peer = await provider(t, (send) => {
    quiet.abort();
    send(ack);
    send(final);
  });
  t.after(() => note.stop());
  note.audio(Buffer.alloc(8000, 4));
  await peer.started.promise;
  note.send();
  assert.equal(await finished.promise, "quiet_hours");
  assert.deepEqual(submitted, [final.transcript]);
  assert.deepEqual([uploads, spoken], [[], []]);
});

test("a blank final is no speech even after nonempty partials", { timeout: 3000 }, async (t) => {
  const peer = await provider(t, (send) => {
    send(ack);
    send({ ...final, transcript: "  " });
  });
  const { note, finished, uploads, submitted, spoken } = recording();
  t.after(() => note.stop());
  note.audio(Buffer.alloc(8000, 4));
  await peer.started.promise;
  note.send();
  assert.equal(await finished.promise, "no_speech");
  assert.deepEqual([uploads, submitted, spoken], [[], [], []]);
});

for (const mode of [undefined, "file", "LIVE", "invalid", "live"])
  test(
    "no audio before release without both opt-ins, operator setting " + (mode ?? "unset"),
    { timeout: 3000 },
    async (t) => {
      const peer = await provider(t, () => assert.fail());
      if (mode === undefined) delete process.env.SAMMY_NOTE_TRANSCRIPTION;
      else process.env.SAMMY_NOTE_TRANSCRIPTION = mode;
      const { note, finished, uploads } = recording(
        undefined,
        undefined,
        mode === "live" ? null : new AbortController(),
      );
      t.after(() => note.stop());
      note.audio(Buffer.alloc(8000, 4));
      await tick();
      assert.equal(uploads.length, 0);
      note.send();
      await finished.promise;
      assert.equal(uploads.length, 1);
      assert.equal(peer.counts.requests, 0);
      assert.equal(peer.counts.connections, 0);
    },
  );

test("the complete 90 second note streams without resampling drift", { timeout: 12000 }, async (t) => {
  const peer = await provider(t, (send) => {
    send(ack);
    send(final);
  });
  const { note, finished, submitted, uploads } = recording();
  t.after(() => note.stop());
  const pcm = Buffer.alloc(DEVICE_NOTE_MAX_BYTES, 3);
  pcm.writeInt16LE(-15322, pcm.length - 2);
  note.audio(pcm.subarray(0, 6400));
  await peer.started.promise;
  for (let i = 6400; i < pcm.length; i += 3200) {
    note.audio(pcm.subarray(i, i + 3200));
    if (i % 32000 === 0) await tick();
  }
  note.send();
  note.send();
  assert.equal(await finished.promise, undefined);
  assert.deepEqual(submitted, [final.transcript]);
  assert.deepEqual(uploads, []);
  assert.deepEqual(Buffer.concat(peer.audio), upstreamPcm(pcm));
  assert.equal(peer.counts.commits, 1);
});

test(
  "withdrawing live transcription closes its socket and retains one complete file for release",
  { timeout: 3000 },
  async (t) => {
    const peer = await provider(t, () => assert.fail("The revoked stream cannot commit"));
    const permission = new AbortController();
    const { note, finished, uploads, submitted } = recording(undefined, undefined, permission);
    t.after(() => note.stop());
    const first = Buffer.alloc(8_000, 3),
      last = Buffer.alloc(8_000, 4);
    note.audio(first);
    await peer.started.promise;
    permission.abort();
    await peer.closed.promise;
    note.audio(last);
    await tick();
    assert.equal(uploads.length, 0);
    note.send();
    await finished.promise;
    assert.deepEqual(uploads, [Buffer.concat([first, last])]);
    assert.deepEqual(submitted, ["Fallback transcript."]);
    assert.equal(peer.counts.connections, 1);
    assert.equal(peer.counts.commits, 0);
  },
);
