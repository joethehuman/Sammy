import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { db } from "../lib/db";
import { openAIVoiceModel } from "../lib/openai-config";
import { speechInstructions, spokenWords } from "../lib/openai-speech";
import { realtimeConnection, type RealtimeConnection } from "../lib/realtime-conversation";
import { SpeechFailure, speechFailure, speechRejection } from "../lib/realtime-speech-error";
import { profileVoices } from "../lib/voice-presets";
import { liveStartup } from "../lib/handheld/live-startup";
import { spokenProjectReceipt } from "../lib/voice-turn";
import { deviceNote } from "./device-note";
import { launchCue } from "../lib/handheld/device-games";
import { alertQuestion, durationQuestion, renderAlertQuestion } from "./twenty-questions-voice";
import { devicePlayback } from "./device-playback";
import {
  noteSpeechBoundary,
  noteSpeechReader,
  prepareNoteSpeech,
  renderNoteSpeech,
} from "./device-note-speech";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("only the opening takes the first substantial pause in a cumulative reply", () => {
  const lead = "Air scatters blue light more,";
  const rest = " so it reaches you from every direction. That makes the sky look blue.";
  const reply = lead + rest;
  for (const final of [true, false]) {
    assert.equal(noteSpeechBoundary(reply, true, final), lead.length);
    assert.equal(noteSpeechBoundary(rest, false, final), rest.length);
    assert.equal(
      noteSpeechBoundary(
        "Ice floats. Water is denser because its molecules pack closer together.",
        true,
        final,
      ),
      "Ice floats.".length,
    );
  }
  const brief = "Yes. That is exactly right.";
  assert.equal(noteSpeechBoundary(brief, true, true), brief.length);
  assert.equal(noteSpeechBoundary(lead + " so", true, false), 0);
  assert.equal(noteSpeechBoundary(lead + " so it", true, false), lead.length);
  assert.equal(noteSpeechBoundary("An incomplete thought", true, false), 0);
  assert.equal(noteSpeechBoundary("An incomplete thought", true, true), "An incomplete thought".length);
  assert.equal(noteSpeechBoundary(" First. Second. Third", false, false), " First. Second.".length);
  assert.equal(
    noteSpeechBoundary("Rain bends light into colors; the colors spread apart.", true, false),
    "Rain bends light into colors;".length,
  );
});

test("streamed names, numbers, pauses, quotes and list items stay intact", () => {
  for (const partial of [
    "Ask Dr.",
    "Ask Dr. Rivera about the U.S.",
    "Try J. K. Lee",
    "Pi starts with 3.",
    "Pi starts with 3.14",
    "Wait... a little longer",
    "Pick red, orange, yellow, green, or blue",
    "When a raindrop bends light, so many colors appear",
    "The sign reads “The rain has stopped, so go inside”",
    "There are five bright colors, something",
  ]) {
    assert.equal(noteSpeechBoundary(partial, true, false), 0, partial);
    assert.equal(noteSpeechBoundary(partial, true, true), partial.length, partial);
  }
  for (const first of [
    "Dr. Rivera says hi.",
    "There are 3.14 cups.",
    "The U.S. team won!",
    "She said, “Let’s go!”",
    "How many do you see?",
  ]) {
    assert.equal(noteSpeechBoundary(first + " A second sentence.", true, false), first.length, first);
  }
});

test("split closers stay with the words and never request a rendition of their own", async () => {
  const answers = [
    "He said, “Ask me again!” I did. Then he said, “Yes.”",
    'Sammy said, "I can do that."',
    "That sounds good. (It really does!)",
    "A blue whale! 🐋",
    "You win!!!",
    "Pi starts with 3.14. Ask Dr. Rivera why.",
  ];
  const signal = AbortSignal.timeout(3000);
  for (const answer of answers)
    for (let split = 1; split < answer.length; split++) {
      const scripts: string[] = [];
      let offset = 0;
      for (const final of [false, true]) {
        const snapshot = final ? answer : answer.slice(0, split);
        while (offset < snapshot.length) {
          const remaining = snapshot.slice(offset);
          const n = noteSpeechBoundary(remaining, !offset, final);
          if (!n) break;
          const phrase = remaining.slice(0, n);
          offset += n;
          await renderNoteSpeech(
            phrase,
            "balanced",
            signal,
            100,
            async () => {},
            "fixture",
            async (text) => {
              scripts.push(text);
              return Buffer.alloc(8, 1);
            },
          );
        }
      }
      assert.equal(offset, answer.length);
      assert.ok(scripts.every((script) => spokenWords(script)));
      assert.equal(spokenWords(scripts.join(" ")), spokenWords(answer));
      if (/[”")]/u.test(answer)) assert.equal(scripts.join(" "), answer);
    }
});

for (const delivery of ["stream", "combined", "revised", "mismatch", "receipt", "launch"] as const)
  test(
    "note opening and remainder play in order with one playback id for " + delivery,
    { timeout: 3000 },
    async (t) => {
      const first = barrier(),
        done = barrier(),
        events: string[] = [],
        ids: string[] = [],
        scripts: string[] = [],
        logs: string[] = [];
      const lead = "Droplets split sunlight into colors,",
        tail = "so we see a rainbow. Each color bends differently.";
      const answer = lead + " " + tail;
      t.mock.method(console, "info", (entry: string) => logs.push(entry));
      t.mock.method(console, "warn", (entry: string) => logs.push(entry));
      const note = deviceNote(
        {
          id: randomUUID(),
          profile: randomUUID(),
          hash: Buffer.alloc(32),
          voice: "balanced",
          speed: 100,
          playback: devicePlayback(
            (type, id) => {
              events.push(type);
              ids.push(id);
            },
            (frame) => {
              events.push("frame" + frame[0]);
              first.resolve();
            },
          ),
          event: (type, detail) => {
            events.push(type);
            if (type === "note.done")
              assert.deepEqual(
                detail,
                delivery === "revised" || delivery === "mismatch" ? { audio: "unavailable" } : undefined,
              );
            if (type === "device.game") assert.deepEqual(detail, { name: "sammy_swims", afterPlayback: true });
          },
          finish: done.resolve,
        },
        {
          reserveDeviceNote: async () => 201,
          cancelVoice: async () => assert.fail(),
          transcribeRecording: async () => "A question.",
          prepareNoteSpeech: (_owner, _voice, _speed, _signal, ready) => {
            ready();
            return {
              synthesize: async (script) => {
                scripts.push(script);
                if (delivery === "mismatch") return null;
                return Buffer.alloc(320, scripts.length);
              },
              close: () => {},
            };
          },
          renderNoteSpeech,
          submitDeviceNote: async (
            _hash,
            _id,
            _q,
            _signal,
            preview,
            _decline,
            game,
            accepted,
            _games,
            _alert,
            receipt,
          ) => {
            accepted!();
            if (delivery === "receipt") {
              receipt!();
              return spokenProjectReceipt;
            }
            if (delivery === "launch") {
              game!({ name: "sammy_swims" });
              return "Opening now.";
            }
            if (delivery === "stream" || delivery === "revised") {
              preview!(lead + " so we", false);
              await first.promise;
              if (delivery === "revised") return "An entirely different answer.";
              preview!(lead + " so we see", false);
            }
            preview!(answer, true);
            preview!(answer, true);
            return answer;
          },
        },
      );
      note.audio(Buffer.alloc(32000, 6));
      note.send();
      await done.promise;
      await note.stop();
      const split = delivery === "combined" || delivery === "stream";
      assert.deepEqual(
        scripts,
        delivery === "receipt"
          ? [spokenProjectReceipt]
          : delivery === "launch"
            ? [launchCue("sammy_swims")]
            : split
              ? [lead, tail]
              : delivery === "mismatch"
                ? [lead, lead]
                : [lead],
      );
      assert.equal(new Set(ids).size, delivery === "mismatch" ? 0 : 1);
      assert.deepEqual(events, [
        "note.accepted",
        ...(delivery === "mismatch"
          ? []
          : [
              "reply.start",
              "frame1",
              ...(split ? ["frame2"] : []),
              delivery === "revised" ? "reply.stop" : "reply.end",
            ]),
        ...(delivery === "launch" ? ["device.game"] : []),
        "note.done",
      ]);
      assert.equal(logs.filter((line) => line.includes("first_phrase")).length, 1);
      const stages = logs.map((line) => JSON.parse(line)).filter((event) => event.stage.startsWith("note_tts"));
      if (delivery === "mismatch") {
        assert.deepEqual(
          stages.map((e) => [e.stage, e.reason, e.phrase, e.attempt]),
          [
            ["note_tts_retry", "transcript_mismatch", 1, 1],
            ["note_tts", "transcript_mismatch", 1, 2],
          ],
        );
        for (const event of stages) {
          assert.equal(event.model, openAIVoiceModel);
          assert.equal(event.provider, "openai");
          assert.equal(event.route, "direct");
        }
      } else assert.equal(stages.length, 0);
      if (delivery === "revised") assert.ok(logs.some((line) => line.includes("answer_changed")));
      assert.doesNotMatch(logs.join(" "), /Droplets|rainbow|Opening now|working on it/);
    },
  );

async function localSpeech(t: TestContext) {
  const metered: string[] = [];
  t.mock.method(db, "connect", async () => ({
    async query(sql: string, values?: string[]) {
      if (sql.includes("INSERT INTO profile_usage_events")) metered.push(values![0]);
      return { rows: [{ restricted: true }] };
    },
    release() {},
  }));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  t.mock.method(https, "request", (options: https.RequestOptions) => {
    assert.equal(options.host, "api.openai.com");
    assert.equal(options.path, "/v1/realtime?model=" + openAIVoiceModel);
    return http.request({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      path: options.path,
      headers: { ...options.headers, Authorization: "Bearer synthetic" },
    });
  });
  return { server, metered };
}

test(
  "note setup sends only voice settings, then verifies independent scripts on one connection",
  { timeout: 5000 },
  async (t) => {
    const { server, metered } = await localSpeech(t);
    const scripts: string[] = [];
    let setups = 0,
      renditions = 0;
    server.on("connection", (socket) => {
      const send = (event: object) => socket.send(JSON.stringify(event));
      send({ type: "session.created" });
      socket.on("message", (raw) => {
        const { type, session, response } = JSON.parse(raw.toString());
        if (type === "session.update") {
          setups++;
          assert.deepEqual(session, {
            type: "realtime",
            audio: {
              output: {
                voice: "shimmer",
                speed: 1.15,
                format: { type: "audio/pcm", rate: 24000 },
              },
            },
          });
          send({ type: "session.updated" });
          return;
        }
        assert.equal(type, "response.create");
        const text = response.input[0].content[0].text;
        const prefix = "Read this line aloud exactly once. Speak only the words in the quoted script.\n";
        assert.ok(text.startsWith(prefix));
        const script = JSON.parse(text.slice(prefix.length));
        assert.equal(response.conversation, "none");
        assert.deepEqual(response.input, [
          { type: "message", role: "user", content: [{ type: "input_text", text }] },
        ]);
        assert.equal(response.instructions, speechInstructions);
        assert.equal(response.tool_choice, "none");
        scripts.push(script);
        const part =
          scripts.length === 3
            ? { transcript: "Extra words." }
            : scripts.length === 4
              ? { text: script }
              : { transcript: script };
        send({ type: "response.output_audio.delta", delta: Buffer.alloc(12, 5).toString("base64") });
        if (scripts.length === 5) return socket.close();
        send({
          type: "response.done",
          response: { status: "completed", output: [{ type: "message", content: [part] }] },
        });
      });
    });
    const profile = randomUUID(),
      signal = AbortSignal.timeout(4000),
      ready = barrier();
    let link: RealtimeConnection | undefined;
    const warm = prepareNoteSpeech(
      profile,
      "af_bella",
      115,
      signal,
      ready.resolve,
      async (...args) => (link = await realtimeConnection(...args)),
    );
    t.after(warm.close);
    await ready.promise;
    assert.equal(scripts.length, 0);
    assert.throws(() => link!.appendAudio(Buffer.alloc(16)), /Speech-only/);
    await assert.rejects(link!.commitAudio(), /Speech-only/);
    const read = (text: string) =>
      warm.synthesize(text, "af_bella", signal, 115, profile, (marks) => {
        assert.ok(marks.requestedAt <= marks.firstPcmAt && marks.firstPcmAt <= marks.verifiedAt);
        renditions++;
      });
    await assert.rejects(warm.synthesize("Other.", "af_bella", signal, 115, randomUUID()), /changed/);
    assert.deepEqual(await read("First."), Buffer.alloc(8, 5));
    assert.deepEqual(await read('Which "Saturday" note?'), Buffer.alloc(8, 5));
    await assert.rejects(read("Third."), { reason: "transcript_mismatch" });
    await assert.rejects(read("Fourth."), { reason: "missing_transcript" });
    await assert.rejects(read("Fifth."), { reason: "disconnected" });
    assert.deepEqual(scripts, ["First.", 'Which "Saturday" note?', "Third.", "Fourth.", "Fifth."]);
    assert.deepEqual({ setups, renditions }, { setups: 1, renditions: 2 });
    assert.deepEqual(metered, Array(4).fill(profile));
  },
);

test("a failed unused connection can fall back once, and cancellation prevents further requests", async () => {
  const lifetime = new AbortController();
  const requests: string[] = [];
  let setups = 0;
  const prepared = prepareNoteSpeech(
    "finch",
    "balanced",
    100,
    lifetime.signal,
    () => assert.fail(),
    async (signal, preset, speed, owner, options) => {
      assert.deepEqual([preset, speed, owner, options], ["balanced", 100, "finch", { outputOnly: true }]);
      if (++setups === 1) throw new SpeechFailure("disconnected");
      return {
        available: () => !signal.aborted,
        speakVerifiedText: async (text: string) => {
          requests.push(text);
          return Buffer.alloc(8);
        },
      } as RealtimeConnection;
    },
  );
  assert.deepEqual(
    await prepared.synthesize("Approved.", "balanced", lifetime.signal, 100, "finch"),
    Buffer.alloc(8),
  );
  lifetime.abort();
  await assert.rejects(prepared.synthesize("Cancelled.", "balanced", lifetime.signal, 100, "finch"));
  assert.deepEqual(requests, ["Approved."]);
  assert.equal(setups, 2);
});

test(
  "every Settings voice matches Live on the prepared socket and after lost partial audio",
  { timeout: 8000 },
  async (t) => {
    const { server, metered } = await localSpeech(t);
    const voices: string[] = [],
      scripts: string[] = [];
    server.on("connection", (socket) => {
      const send = (event: object) => socket.send(JSON.stringify(event));
      send({ type: "session.created" });
      socket.on("message", (raw) => {
        const { type, session, response } = JSON.parse(raw.toString());
        if (type === "session.update") {
          voices.push(session.audio.output.voice);
          assert.equal(session.audio.output.speed, 1.1);
          return send({ type: "session.updated" });
        }
        assert.equal(type, "response.create");
        const text = JSON.parse(response.input[0].content[0].text.split("\n").at(-1));
        scripts.push(text);
        const partial = scripts.length % 2 === 1;
        send({
          type: "response.output_audio.delta",
          delta: Buffer.alloc(12, partial ? 9 : 5).toString("base64"),
        });
        if (partial) return socket.close();
        send({
          type: "response.done",
          response: { status: "completed", output: [{ type: "message", content: [{ transcript: text }] }] },
        });
      });
    });
    const choices = profileVoices("managed");
    assert.equal(choices.length, 7);
    const profile = randomUUID();
    for (const { id, label } of choices) {
      const voice = liveStartup("Sammy", "{}", id, 110).session.audio.output.voice;
      assert.equal(voice, label.toLowerCase());
      const signal = AbortSignal.timeout(3000);
      const warm = prepareNoteSpeech(profile, id, 110, signal, () => {});
      const frames: Buffer[] = [];
      try {
        await renderNoteSpeech(
          "Rain falls.",
          id,
          signal,
          110,
          async (frame) => {
            frames.push(frame);
          },
          profile,
          warm.synthesize,
        );
      } finally {
        warm.close();
      }
      assert.deepEqual(voices.splice(0), [voice, voice]);
      assert.deepEqual(scripts.splice(0), ["Rain falls.", "Rain falls."]);
      assert.deepEqual(frames, [Buffer.alloc(8, 5)]);
    }
    assert.deepEqual(metered, Array(choices.length).fill(profile));
  },
);

test(
  "a rejected speech handshake never tries another route or resubmits the script",
  { timeout: 3000 },
  async (t) => {
    let connections = 0;
    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(429);
      res.end("private detail");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    t.mock.method(https, "request", (options: https.RequestOptions) =>
      http.request({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        path: options.path,
        headers: { ...options.headers, Authorization: "Bearer synthetic" },
      }),
    );
    const signal = AbortSignal.timeout(2000);
    const warm = prepareNoteSpeech("finch", "balanced", 100, signal, () => assert.fail());
    t.after(warm.close);
    await assert.rejects(
      renderNoteSpeech("Clouds.", "balanced", signal, 100, async () => assert.fail(), "finch", warm.synthesize),
      { reason: "rate_limit", status: 429 },
    );
    assert.equal(connections, 1);
  },
);

test(
  "a policy close on an idle prepared socket blocks reconnect before a script is sent",
  { timeout: 3000 },
  async (t) => {
    const { server } = await localSpeech(t);
    const closed = barrier();
    let setups = 0;
    server.on("connection", (socket) => {
      setups++;
      socket.send(JSON.stringify({ type: "session.created" }));
      socket.on("message", (raw) => {
        assert.equal(JSON.parse(raw.toString()).type, "session.update");
        socket.send(JSON.stringify({ type: "session.updated" }));
        socket.close(1008);
      });
    });
    const signal = AbortSignal.timeout(2000);
    const warm = prepareNoteSpeech(
      "finch",
      "balanced",
      100,
      signal,
      () => {},
      async (...args) => {
        const link = await realtimeConnection(...args);
        link.disconnected.addEventListener("abort", closed.resolve, { once: true });
        return link;
      },
    );
    t.after(warm.close);
    await closed.promise;
    await assert.rejects(warm.synthesize("Clouds.", "balanced", signal, 100, "finch"), { reason: "rejected" });
    assert.equal(setups, 1);
  },
);

test(
  "speech response errors distinguish policy, rate limits, malformed audio and transient failures",
  { timeout: 5000 },
  async (t) => {
    const { server } = await localSpeech(t);
    const warnings: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(JSON.stringify(args)));
    const cases = [
      { status: "incomplete", status_details: { reason: "content_filter" } },
      { status: "failed", status_details: { error: { type: "server_error", code: "rate_limit_exceeded" } } },
      { status: "completed", output: [{ type: "message", content: [{ type: "refusal" }] }] },
      { status: "completed", output: [] },
      { status: "failed", status_details: { error: { type: "server_error" } } },
    ];
    const expected = [
      "filtered",
      "rate_limit",
      "filtered",
      "invalid_audio",
      "provider_unavailable",
      "rejected",
      "rejected",
    ];
    let requests = 0;
    server.on("connection", (socket) => {
      const send = (event: object) => socket.send(JSON.stringify(event));
      send({ type: "session.created" });
      socket.on("message", (raw) => {
        if (JSON.parse(raw.toString()).type === "session.update") return send({ type: "session.updated" });
        const i = requests++;
        if (i === 5)
          return send({ type: "error", error: { code: "private provider words", message: "private script" } });
        if (i === 6) return socket.close(1008, "private rejection");
        if (i === 3) send({ type: "response.output_audio.delta", delta: "AA==" });
        send({ type: "response.done", response: cases[i] });
      });
    });
    for (const reason of expected) {
      const signal = AbortSignal.timeout(2000);
      const warm = prepareNoteSpeech("finch", "balanced", 100, signal, () => {});
      try {
        await assert.rejects(
          warm.synthesize("Private script.", "balanced", signal, 100, "finch"),
          (error: unknown) => {
            assert.ok(error instanceof SpeechFailure);
            assert.equal(error.reason, reason);
            assert.equal(error.retryable, reason === "provider_unavailable");
            assert.doesNotMatch(error.message, /private/i);
            return true;
          },
        );
      } finally {
        warm.close();
      }
    }
    assert.equal(requests, expected.length);
    assert.deepEqual(warnings, []);
  },
);

test("a slow retry times out before any late bytes reach playback", async (t) => {
  const stop = new AbortController(),
    timeouts: number[] = [];
  const signal = AbortSignal.timeout(3000);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return ms === 5000 ? stop.signal : signal;
  });
  let attempts = 0;
  await assert.rejects(
    renderNoteSpeech(
      "Wind.",
      "balanced",
      signal,
      100,
      async () => assert.fail(),
      "finch",
      async () => {
        if (++attempts === 1) return null;
        stop.abort(new DOMException("timed out", "TimeoutError"));
        return Buffer.alloc(8);
      },
    ),
    { name: "TimeoutError" },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(timeouts, [22000, 5000]);
});

test("rejected, unsafe, invalid or expired replies and optional game cues get no retry", async () => {
  const signal = AbortSignal.timeout(2000);
  for (const failure of [
    speechRejection({ type: "server_error" }, "incomplete", "content_filter"),
    speechRejection({ code: "rate_limit_exceeded" }),
    speechRejection({ code: "insufficient_quota" }),
    speechRejection({ code: "invalid_api_key" }),
    speechRejection(undefined, "cancelled"),
    speechRejection(undefined, "incomplete"),
    speechRejection({ code: "private detail" }),
    speechFailure({ status: 403 }),
    speechFailure({ status: 401 }),
    speechFailure(new Error("private detail")),
    new SpeechFailure("timeout"),
  ]) {
    let attempts = 0;
    await assert.rejects(
      renderNoteSpeech(
        "Private script.",
        "balanced",
        signal,
        100,
        async () => assert.fail(),
        "finch",
        async () => {
          attempts++;
          throw failure;
        },
      ),
      { reason: failure.reason },
    );
    assert.equal(attempts, 1);
    assert.doesNotMatch(failure.message, /private/i);
  }
  for (const pcm of [Buffer.alloc(3), Buffer.alloc(640002), null]) {
    let attempts = 0;
    await assert.rejects(
      renderNoteSpeech(
        "One cue.",
        "balanced",
        signal,
        100,
        async () => assert.fail(),
        "finch",
        async () => {
          attempts++;
          return pcm;
        },
        { launch: pcm === null },
      ),
    );
    assert.equal(attempts, 1);
  }
});

test("one retry budget covers separate segments and phrase splits, before any playback or cache write", async () => {
  const signal = AbortSignal.timeout(2000),
    reader = noteSpeechReader(),
    profile = randomUUID();
  const frames: number[] = [],
    scripts: string[] = [];
  const speak = (text: string) =>
    renderNoteSpeech(
      text,
      "balanced",
      signal,
      100,
      async (frame) => {
        frames.push(frame[0]);
      },
      profile,
      async (phrase) => {
        scripts.push(phrase);
        if (scripts.length === 2) throw speechFailure({ status: 503 });
        if (scripts.length === 4) return null;
        return Buffer.alloc(8, scripts.length);
      },
      { reader },
    );
  const start = Array(24).fill("cloud").join(" ");
  await speak(start + " rain");
  await assert.rejects(speak("Sun."), { reason: "transcript_mismatch" });
  assert.deepEqual(scripts, [start, "rain", "rain", "Sun."]);
  assert.deepEqual(frames, [1, 3]);
  assert.deepEqual(reader.position, { phrase: 3, attempt: 1 });
  let requests = 0;
  const receipt = () =>
    renderNoteSpeech(
      spokenProjectReceipt,
      "balanced",
      signal,
      100,
      async (frame) => {
        frames.push(frame[0]);
      },
      profile,
      async () => (++requests < 3 ? Buffer.alloc(0) : Buffer.alloc(8, 7)),
      { projectReceipt: true },
    );
  await assert.rejects(receipt(), { reason: "missing_audio" });
  await receipt();
  await receipt();
  assert.equal(requests, 3);
  assert.deepEqual(frames, [1, 3, 7, 7]);
});

for (const outcome of [
  "recovered",
  "exhausted",
  "withdrawn",
  "quiet",
  "stopped",
  "write_failed",
  "revised",
  "limited",
] as const)
  test(
    "a failed tail never repeats the decision or the verified opening, " + outcome,
    { timeout: 3000 },
    async (t) => {
      const finished = barrier(),
        retrying = barrier(),
        aborted = barrier(),
        quiet = new AbortController();
      const scripts: string[] = [],
        frames: number[] = [],
        events: string[] = [],
        logs: string[] = [];
      const lead = "The wind pushes water.",
        tail = "That makes waves.",
        answer = lead + " " + tail;
      const profile = randomUUID();
      let submissions = 0,
        transcriptions = 0,
        result: object | undefined,
        reason: string | undefined;
      t.mock.method(console, "info", (line: string) => logs.push(line));
      t.mock.method(console, "warn", (line: string) => logs.push(line));
      const note = deviceNote(
        {
          hash: Buffer.alloc(32),
          id: randomUUID(),
          profile,
          voice: "am_onyx",
          speed: 105,
          quiet: quiet.signal,
          mediaFlow: outcome !== "write_failed",
          playback: devicePlayback(
            (type) => events.push(type),
            (pcm) => {
              if (outcome === "write_failed") throw new Error("private writer failure");
              frames.push(pcm[0]);
            },
          ),
          event(type, detail) {
            events.push(type);
            if (type === "note.done") result = detail;
          },
          finish(why) {
            reason = why;
            finished.resolve();
          },
        },
        {
          reserveDeviceNote: async () => 201,
          cancelVoice: async () => assert.fail(),
          transcribeRecording: async () => {
            transcriptions++;
            return "My private recording.";
          },
          submitDeviceNote: async (_hash, _id, _text, _signal, preview, withdraw, _game, accepted) => {
            submissions++;
            accepted!();
            preview!(lead + " That", false);
            preview!(answer, true);
            if (outcome === "withdrawn" || outcome === "quiet" || outcome === "revised") {
              await retrying.promise;
              if (outcome === "withdrawn") withdraw!();
              if (outcome === "quiet") quiet.abort();
              if (outcome === "revised") return "A different sentence.";
            }
            return answer;
          },
          prepareNoteSpeech: () => ({
            close() {},
            synthesize: async (text, voice, stop, speed, owner) => {
              assert.deepEqual([voice, speed, owner], ["am_onyx", 105, profile]);
              scripts.push(text);
              if (scripts.length === 1) return Buffer.alloc(2560, 1);
              if (outcome === "limited")
                throw Object.assign(new Error("private provider error"), { status: 429 });
              if (scripts.length === 2) return null;
              if (outcome === "exhausted") throw new SpeechFailure("disconnected");
              if (outcome !== "recovered") {
                retrying.resolve();
                await once(stop, "abort");
                aborted.resolve();
              }
              return Buffer.alloc(320, 2);
            },
          }),
          renderNoteSpeech,
        },
      );
      note.audio(Buffer.alloc(32000, 4));
      note.send();
      if (outcome === "stopped") {
        await retrying.promise;
        await note.stop("disconnected");
        await aborted.promise;
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(!events.includes("note.done"));
      } else {
        await finished.promise;
        await note.stop();
        assert.equal(reason, outcome === "quiet" ? "quiet_hours" : undefined);
        assert.deepEqual(
          result,
          outcome === "withdrawn"
            ? { audio: "removed" }
            : ["exhausted", "limited"].includes(outcome)
              ? { audio: "unavailable", voiceUnavailable: true }
              : ["revised", "write_failed"].includes(outcome)
                ? { audio: "unavailable" }
                : undefined,
        );
      }
      assert.deepEqual([submissions, transcriptions], [1, 1]);
      assert.deepEqual(
        scripts,
        outcome === "write_failed" ? [lead] : outcome === "limited" ? [lead, tail] : [lead, tail, tail],
      );
      const log = logs.map((line) => JSON.parse(line));
      assert.doesNotMatch(logs.join(" "), /private|wind pushes|waves|different sentence|am_onyx/);
      const retries = log.filter((e) => e.stage === "note_tts_retry");
      assert.equal(retries.length, ["limited", "write_failed"].includes(outcome) ? 0 : 1);
      if (retries.length) assert.equal(retries[0].phrase, 2);
      assert.equal(log.filter((e) => e.stage === "note_tts_recovered").length, outcome === "recovered" ? 1 : 0);
      const failures = log.filter((e) => e.stage === "note_tts");
      assert.equal(failures.length, ["exhausted", "limited"].includes(outcome) ? 1 : 0);
      if (outcome === "limited")
        assert.deepEqual([failures[0].reason, failures[0].status], ["rate_limit", 429]);
      if (outcome === "exhausted")
        assert.deepEqual([failures[0].reason, failures[0].attempt], ["disconnected", 2]);
      if (outcome === "write_failed")
        assert.ok(log.some((e) => e.stage === "note_playback" && e.reason === "write_failed"));
      if (["exhausted", "limited", "recovered"].includes(outcome)) {
        assert.deepEqual(frames, outcome === "recovered" ? [1, 1, 2] : [1, 1]);
        assert.deepEqual(events, ["note.accepted", "reply.start", "reply.end", "note.done"]);
      } else {
        assert.ok(!frames.includes(2));
        assert.ok(events.includes("reply.stop"));
      }
    },
  );

test("fixed timer questions isolate voice settings and discard a cancelled reading", async () => {
  const settings = { profile: randomUUID(), mode: "managed", voice: "balanced", speed: 100 } as const;
  const signal = new AbortController().signal;
  let renders = 0;
  const render = async () => Buffer.alloc(16, ++renders);
  const cancelled = new AbortController();
  await assert.rejects(
    renderAlertQuestion(durationQuestion, settings, cancelled.signal, async () => {
      cancelled.abort();
      return render();
    }),
  );
  const first = await renderAlertQuestion(durationQuestion, settings, signal, render);
  assert.equal(first[0], 2);
  assert.equal(await renderAlertQuestion(durationQuestion, settings, signal, render), first);
  assert.notEqual(await renderAlertQuestion(alertQuestion, settings, signal, render), first);
  for (const change of [{ profile: randomUUID() }, { voice: "feminine" as const }, { speed: 105 }])
    assert.notEqual(
      await renderAlertQuestion(durationQuestion, { ...settings, ...change }, signal, render),
      first,
    );
  assert.equal(renders, 6);
});

test("only confirmed static launch cues can reuse verified audio across launches", async () => {
  const profile = randomUUID(),
    signal = AbortSignal.timeout(3000);
  let renders = 0;
  const play = async (text: string, launch = true, owner = profile, speed = 100) => {
    const frames: Buffer[] = [];
    await renderNoteSpeech(
      text,
      "balanced",
      signal,
      speed,
      async (frame) => {
        frames.push(frame);
      },
      owner,
      async () => Buffer.alloc(8, ++renders),
      { launch },
    );
    return Buffer.concat(frames)[0];
  };
  const swims = launchCue("sammy_swims"),
    hoops = launchCue("sammy_hoops");
  assert.equal(await play(swims), 1);
  assert.equal(await play(swims), 1);
  assert.equal(await play(hoops), 2);
  assert.equal(await play(swims, false), 3);
  assert.equal(await play(swims, true, randomUUID()), 4);
  assert.equal(await play(swims, true, profile, 115), 5);
  assert.equal(await play("One more round!"), 6);
  assert.equal(await play("One more round!"), 7);
});

test("only a confirmed fixed receipt can reuse a rendition for that profile, speed and voice", async () => {
  const profile = randomUUID(),
    signal = AbortSignal.timeout(3000);
  let cached = 0,
    renders = 0;
  const play = async (
    confirmed: boolean,
    owner: string = profile,
    speed = 100,
    script = spokenProjectReceipt,
  ) => {
    const frames: Buffer[] = [];
    await renderNoteSpeech(
      script,
      "balanced",
      signal,
      speed,
      async (frame) => {
        frames.push(frame);
      },
      owner,
      async () => Buffer.alloc(8, ++renders),
      { projectReceipt: confirmed, onCached: () => cached++ },
    );
    return Buffer.concat(frames)[0];
  };
  assert.equal(await play(false), 1);
  assert.equal(await play(true), 2);
  assert.equal(await play(true), 2);
  assert.equal(await play(false), 3);
  assert.equal(await play(true, randomUUID()), 4);
  assert.equal(await play(true, profile, 115), 5);
  assert.equal(await play(true, profile, 100, "Work on that project stopped."), 6);
  assert.equal(cached, 1);
});

test(
  "note admission starts setup and follower withdrawal cancels the whole lookahead queue",
  { timeout: 3000 },
  async () => {
    const first = barrier(),
      done = barrier();
    const events: string[] = [];
    let renders = 0;
    const playback = devicePlayback(
      (type) => events.push(type),
      (_frame, signal) => {
        events.push("audio");
        first.resolve();
        return once(signal, "abort");
      },
      { leadMs: 960 },
    );
    const note = deviceNote(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        mediaFlow: true,
        playback,
        event: (type, detail) => {
          events.push(type);
          if (type === "note.done") assert.deepEqual(detail, { audio: "removed" });
        },
        finish: done.resolve,
      },
      {
        reserveDeviceNote: async () => 201,
        cancelVoice: async () => assert.fail(),
        transcribeRecording: async () => "A question.",
        prepareNoteSpeech: (_owner, _voice, _speed, signal, ready) => {
          events.push("setup");
          ready();
          signal.addEventListener("abort", () => events.push("abort"), { once: true });
          return {
            synthesize: async () => {
              renders++;
              return Buffer.alloc(64000, 5);
            },
            close: () => {},
          };
        },
        renderNoteSpeech,
        submitDeviceNote: async (_hash, _id, _q, _signal, preview, decline, _game, accepted) => {
          assert.equal(events.length, 0);
          accepted!();
          preview!("First.", false);
          preview!("First. Second.", false);
          await first.promise;
          decline!();
          return "Reply removed.";
        },
      },
    );
    note.audio(Buffer.alloc(32000, 5));
    note.send();
    await done.promise;
    await note.stop();
    assert.equal(renders, 1);
    assert.equal(playback.pendingBytes, 0);
    assert.deepEqual(events, [
      "note.accepted",
      "setup",
      "reply.start",
      "audio",
      "abort",
      "reply.stop",
      "note.done",
    ]);
  },
);
