import assert from "node:assert/strict";
import { once, on } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { connectLive, type LiveCallbacks, type LiveClose } from "./sammy-live-provider";
import { boundedLiveContext, liveStartup } from "../lib/handheld/live-startup";
import { devicePlayback } from "./device-playback";
import { deviceCall } from "./device-call";
import { attachDevice } from "./sammy-device";
import { sammyDecisionInstructions, sammyPersonality } from "../lib/family-context";
import { deviceContextChange } from "../lib/device-thread-context";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

async function network() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address);
  const url = "ws://127.0.0.1:" + address.port;
  return {
    server,
    url,
    stop: () => {
      for (const ws of server.clients) ws.terminate();
      server.close();
    },
  };
}

test("a full Live startup keeps the latest web correction and both sides of the last call", () => {
  const memoryEditedAt = "2026-12-19T16:04:00.000Z";
  const context = {
    tools: ["recall_search", "recall_read"],
    memberProfile: { name: "Pip", age: 7 },
    memoryEditedAt,
    savedFactCount: 21,
    localDate: "2026-12-19",
    localTime: "Saturday 08:04 GMT-8 America/Los_Angeles",
    facts: [{ id: "gecko", text: "My gecko is called Pippa.", asOf: memoryEditedAt }],
    history: [
      { id: "first", question: "Use red.", answer: "Sure." },
      { id: "latest", question: "Use blue instead.", answer: "🐳".repeat(1200), time: memoryEditedAt },
    ],
    calls: [
      { id: "old", role: "assistant", text: "Red it is." },
      { id: "ask", role: "user", text: "What about the tail? " + "🦎".repeat(1500) },
      { id: "reply", role: "assistant", text: "The tail " + "🦎".repeat(1500) + " should be blue too." },
    ],
  };
  const packed = boundedLiveContext(JSON.stringify(context));
  assert.ok(Buffer.byteLength(packed) <= 7900);
  const snapshot = JSON.parse(packed);
  assert.equal(snapshot.localDate, context.localDate);
  assert.equal(snapshot.localTime, context.localTime);
  assert.equal(snapshot.memoryEditedAt, memoryEditedAt);
  assert.equal(snapshot.savedFactCount, 21);
  assert.deepEqual(snapshot.facts, context.facts);
  assert.equal(snapshot.history.at(-1).question, "Use blue instead.");
  assert.equal(snapshot.history.at(-1).time, memoryEditedAt);
  assert.equal(snapshot.calls.at(-2)?.id, "ask");
  assert.equal(snapshot.calls.at(-1)?.id, "reply");
  assert.match(snapshot.calls.at(-1).text, /….*blue too/);
  assert.doesNotMatch(packed, /\uFFFD|\\ud[89ab][0-9a-f]{2}/i);
  const huge = boundedLiveContext(JSON.stringify({ facts: [{ id: "large", text: "🦎".repeat(2100) }] }));
  assert.ok(Buffer.byteLength(huge) <= 7900);
  assert.deepEqual(JSON.parse(huge).facts, []);
});

test("Live context keeps tool names and item references for follow-up actions", () => {
  const project = randomUUID(),
    item = randomUUID();
  const context = {
    tools: ["project", "recall_read"],
    projects: [{ id: project, title: "A short story", status: "complete" }],
    files: [{ id: item, project, ref: "file:" + item, name: "Story.pdf", version: 1 }],
  };
  const { session } = liveStartup("Sammy", JSON.stringify(context), "balanced", 100);
  const message = session.input[0].content[0].text;
  assert.deepEqual(JSON.parse(message.slice(message.indexOf("{"))), context);
  const next = JSON.stringify({ ...context, files: [{ ...context.files[0], version: 2 }] });
  const changes = deviceContextChange(JSON.stringify(context), next);
  assert.equal(changes.reset, false);
  assert.ok(changes.updates?.some((hint) => Buffer.byteLength(hint) <= 450 && hint.includes("file:" + item)));
});

test("a fresh Live session listens first for both new and existing conversations", () => {
  for (const context of ["", '{"history":[{"answer":"Previous turn"}]}']) {
    const { input, instructions, audio, model } = liveStartup("Sammy", context, "af_bella", 100).session;
    assert.equal(model, "gpt-live-1.1");
    assert.deepEqual(audio, { format: { type: "audio/pcm", rate: 16000 }, output: { voice: "shimmer" } });
    assert.deepEqual(
      input.map((message) => message.role),
      context ? ["user", "developer"] : ["developer"],
    );
    const instruction = input.at(-1)!.content[0];
    assert.equal(instruction.type, "input_text");
    assert.match(instruction.text, /listen.*after the caller speaks/i);
    assert(instructions.startsWith(instruction.text));
    assert.doesNotMatch(instructions, /greet/i);
  }
});

test("the live call explains this device and project delivery without managed JSON instructions", async () => {
  const personality = await sammyPersonality();
  const call = liveStartup(personality, '{"tools":["project"]}', "balanced", 100);
  const instructions = call.session.instructions;
  assert.match(instructions, /speaking to you live/i);
  assert.match(instructions, /handheld device/);
  assert.match(instructions, /Game Boy/);
  assert.match(instructions, /Saved/);
  assert.match(instructions, /Play/);
  assert.doesNotMatch(instructions, /Return one JSON object|WaveShare/i);
  assert.match(await sammyDecisionInstructions(), /Return one JSON object/);
  assert.match(instructions, /did not report its installed games/);
  assert.doesNotMatch(instructions, /Sammy (Hoops|Swims)/);
  const restricted = liveStartup(personality, '{"tools":[]}', "balanced", 100, {
    games: { swims: true, hoops: false, questions: true },
  }).session.instructions;
  assert.match(restricted, /projects.*unavailable/i);
  assert.match(restricted, /Sammy Swims/);
  assert.doesNotMatch(restricted, /Sammy Hoops|download the ROM/i);
});

test("Live handles conversation itself and delegates only work needing the backend", async () => {
  const persona = await sammyPersonality();
  for (const tools of [[], ["project", "search", "recall_search", "note", "device_alert"]]) {
    const { session } = liveStartup(persona, JSON.stringify({ tools }), "balanced", 100);
    assert.deepEqual(session.delegation, { type: "client", acknowledgement_delay_ms: 800 });
    const [policy, backend] = session.instructions.split("Backend tools");
    assert.match(
      policy,
      /Do not delegate.*stories.*general knowledge.*interesting facts.*reasoning.*brainstorming/,
    );
    assert.match(policy, /Skip filler and promises/);
    assert.match(
      policy,
      /Delegate to the backend.*fresh external information.*past statements.*saves.*files.*project/,
    );
    assert.match(policy, /Delegate built-in play requests immediately/);
    assert.match(policy, /Delegate requests to make something.*new video game/);
    assert.match(policy, /Handle brainstorming and conversational corrections in chat/);
    assert.match(policy, /device cue local games.*Twenty Questions.*relay the returned instructions once/);
    assert.match(policy, /Ending play keeps the call open/);
    assert.match(policy, /home screen.*one short warm goodbye.*keep talking.*stay with them/);
    assert.match(policy, /Let the answer stand without always asking another question/);
    assert.doesNotMatch(policy, /450 bytes|140 words/);
    assert.doesNotMatch(backend, /stories|interesting facts/);
    assert.equal(backend.includes("Look up current information"), tools.includes("search"));
    assert.equal(backend.includes("Saved → Chromatic"), tools.includes("project"));
  }
});

test("a capability change sends complete permissions before ordinary record hints", () => {
  const before = JSON.stringify({ tools: ["note", "generate_image"], projects: [] });
  const after = JSON.stringify({ tools: ["note", "project"], projects: [{ id: "p", title: "A".repeat(900) }] });
  const changed = deviceContextChange(before, after);
  assert.equal(changed.reset, false);
  const updates = changed.capabilityUpdates!;
  assert.match(updates[0], /replaces the earlier list/i);
  assert.match(updates[0], /project/i);
  assert.doesNotMatch(updates[0], /image|conversation/i);
  assert.match(updates.join("\n"), /Saved.*Files/);
  assert.match(updates.join("\n"), /Game Boy/);
  assert(updates.every((line) => Buffer.byteLength(line) <= 450));
  assert(changed.updates && Buffer.byteLength(changed.updates[0]) <= 450);
  assert.match(changed.updates[0], /Data only.*omitted details if needed/);
  assert.deepEqual(deviceContextChange(after, before), { reset: true });
  const revoked = deviceContextChange(
    after,
    JSON.stringify({ tools: ["note"], projects: [{ id: "p", title: "A".repeat(900) }] }),
  );
  assert.doesNotMatch(revoked.capabilityUpdates![0], /project/i);
  assert.match(revoked.capabilityUpdates!.join("\n"), /projects.*unavailable/i);
  assert.match(deviceContextChange(before, '{"tools":[]}').capabilityUpdates![0], /available actions: none\./);
});

test("an open call sends cleared pronouns as a required profile replacement", { timeout: 3000 }, async (t) => {
  const provider = deferred<LiveCallbacks>();
  const update = deferred<{ message: string; required: boolean }>();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const profile = { name: "Robin", preferredName: "Ro", age: 11 };
  let snapshot = JSON.stringify({ memberProfile: { ...profile, genderOrPronouns: "they/them" } });
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "af_bella",
      speed: 100,
      event: () => {},
      finish: (reason) => assert.fail(reason),
      playback: devicePlayback(
        () => {},
        () => {},
      ),
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => snapshot,
      sammyPersonality,
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async () => {},
      openAISpeech: async () => null,
      connectLive: (_start, callbacks) => {
        provider.resolve(callbacks);
        return {
          audio: () => {},
          close: async () => {},
          result: () => {},
          context: (message, required = false) => update.resolve({ message, required }),
        };
      },
    },
  );
  try {
    const model = await provider.promise;
    model.ready();
    now += 2100;
    snapshot = JSON.stringify({ memberProfile: profile });
    model.transcript("user", "What makes waves?", 0, 1000);
    assert.deepEqual(await update.promise, { message: snapshot, required: true });
  } finally {
    await call.stop("ended");
  }
});

test("concurrent live changes keep separate complete records and references", () => {
  const files = Array.from({ length: 4 }, (_, i) => ({
    id: randomUUID(),
    project: randomUUID(),
    name: "Artwork " + i + " 🦈".repeat(280),
    playable: i === 1,
    inSaved: true,
  }));
  const facts = [{ id: randomUUID(), text: "I like kayaking." }];
  const history = [{ id: randomUUID(), question: "Why?", answer: "It's interesting. ".repeat(80) }];
  const { updates } = deviceContextChange("{}", JSON.stringify({ files, facts, history }));
  assert.ok(updates && updates.length >= 4);
  const records = updates.flatMap((message) => {
    assert.ok(Buffer.byteLength(message) <= 450);
    assert.doesNotMatch(message, /\uFFFD|\\ud[89ab][0-9a-f]{2}/i);
    return message
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
  });
  assert.deepEqual(
    records.map((row) => row.id),
    [...files, ...history, ...facts].map((row) => row.id),
  );
  assert.deepEqual(
    records.slice(0, 4).map((row) => row.project),
    files.map((row) => row.project),
  );
  assert.equal(records.at(-1).text, facts[0].text);
  assert.deepEqual(deviceContextChange(JSON.stringify({ history }), "{}"), { reset: true });
});

test(
  "the ready event selects the cached voice and silence keeps Live output gated",
  { timeout: 3000 },
  async () => {
    const provider = deferred<LiveCallbacks>();
    const audible = deferred<void>();
    const frames: string[] = [];
    const completed: string[] = [];
    const uplink: Buffer[] = [];
    const events: Array<[string, object | undefined]> = [];
    const playback = devicePlayback(
      (type) => frames.push(type),
      () => audible.resolve(),
    );
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "af_bella",
        speed: 100,
        event: (type, detail) => events.push([type, detail]),
        finish: (reason) => assert.fail(reason),
        playback,
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async (_hash, _call, _id, role, text, state) => {
          if (state === "complete" && role === "assistant") completed.push(text);
        },
        openAISpeech: async () => null,
        connectLive: (start, callbacks) => {
          assert.equal(start.session.audio.output.voice, "shimmer");
          provider.resolve(callbacks);
          return {
            audio: (pcm) => uplink.push(pcm),
            close: async () => {},
            context: () => {},
            result: () => {},
          };
        },
      },
    );
    try {
      const model = await provider.promise;
      assert.deepEqual(events, []);
      model.ready();
      assert.deepEqual(events, [["call.ready", { greetingVoice: "shimmer" }]]);

      const muted = Buffer.alloc(2560);
      call.audio(muted);
      assert.deepEqual(uplink, [muted]);
      model.transcript("assistant", "An unexpected opening.", 0, 400);
      model.audio(Buffer.alloc(1280, 4));
      assert.deepEqual(frames, []);

      model.transcript("user", "What is two plus two?", 1600, 1900);
      model.transcript("assistant", "Four.", 2100, 2400);
      model.audio(Buffer.alloc(1280, 4));
      await audible.promise;
      assert.deepEqual(frames, ["reply.start"]);
    } finally {
      await call.stop("ended");
    }
    assert.deepEqual(completed, ["Four."]);
  },
);

test(
  "only opted-in, admitted calls get one early greeting while the provider connects",
  { timeout: 3000 },
  async () => {
    const provider = deferred<LiveCallbacks>();
    const admit = deferred<void>();
    const events: Array<[string, object | undefined]> = [];
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "af_bella",
        speed: 100,
        device: { games: { hoops: false, swims: false, questions: true }, earlyGreeting: true },
        playback: devicePlayback(
          () => {},
          () => {},
        ),
        event: (name, details) => events.push([name, details]),
        finish: (reason) => assert.fail(reason),
      },
      {
        startDeviceCall: () => admit.promise,
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async () => {},
        openAISpeech: async () => null,
        connectLive: (_start, callbacks) => {
          provider.resolve(callbacks);
          return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
        },
      },
    );
    try {
      assert.deepEqual(events, []);
      admit.resolve();
      const model = await provider.promise;
      assert.deepEqual(events, [["call.greeting", { greetingVoice: "shimmer" }]]);
      model.ready();
      assert.deepEqual(events, [
        ["call.greeting", { greetingVoice: "shimmer" }],
        ["call.ready", undefined],
      ]);
    } finally {
      await call.stop("ended");
    }
  },
);

test(
  "a described game launches after spoken confirmation even without Live delegation",
  { timeout: 4000 },
  async () => {
    const provider = deferred<LiveCallbacks>();
    const appending = deferred<void>(),
      allowDrain = deferred<void>(),
      launched = deferred<void>();
    const events: string[] = [];
    const playback = {
      ...devicePlayback(
        () => {},
        () => {},
      ),
      append: async (_id: string, pcm: Buffer) => {
        assert(pcm.length > 32_000, "the spoken game confirmation reaches playback");
        events.push("audio");
        appending.resolve();
      },
      end: async () => {
        await allowDrain.promise;
        events.push("drained");
      },
    };
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "af_bella",
        speed: 90,
        device: { games: { hoops: true, swims: false, questions: true } },
        playback,
        event(type, payload) {
          if (type !== "device.game") return;
          assert.deepEqual(payload, { name: "sammy_hoops", afterPlayback: true });
          events.push("game");
          launched.resolve();
        },
        finish: (reason) => assert.fail(reason),
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => '{"tools":["device_alert","project","note"]}',
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        saveDeviceSpeech: async () => {},
        understandTurn: async (state) => ({
          plan:
            state.text === "Let's play that basketball one."
              ? { kind: "game", game: "hoops" }
              : { kind: "talk" },
        }),
        delegateDeviceCall: async (_hash, _call, _id, question, notify, context) => {
          assert.equal(question, "Let's play that basketball one.");
          assert.deepEqual(context?.plan, { kind: "game", game: "hoops" });
          assert.equal(context?.available.swims, false);
          notify!({ name: "sammy_hoops" });
          return "Let’s play Sammy Hoops!";
        },
        openAISpeech: async (line, voice, _signal, speed, profile) => {
          assert.equal(line, "You’re on!");
          assert.equal(voice, "af_bella");
          assert.equal(speed, 90);
          assert.equal(typeof profile, "string");
          return Buffer.alloc(48_000, 1);
        },
        connectLive: (start, callbacks) => {
          assert.equal(start.session.audio.output.voice, "shimmer");
          assert.match(start.session.input.at(-1)!.content[0].text, /Start by listening quietly/);
          assert.match(start.session.instructions, /Sammy Hoops/);
          assert.doesNotMatch(start.session.instructions, /Sammy Swims/);
          assert.match(start.session.instructions, /timers/i);
          assert.match(start.session.instructions, /Game Boy/);
          assert.match(start.session.instructions, /note.*Saved/i);
          provider.resolve(callbacks);
          return {
            audio: () => {},
            close: async () => {},
            context: () => {},
            result: () => assert.fail("a local game uses its finished launch line"),
          };
        },
      },
    );
    try {
      const model = await provider.promise;
      model.ready();
      model.transcript("assistant", "A duplicate greeting.", 0, 500);
      model.audio(Buffer.alloc(3200, 5));
      assert.deepEqual(events, []);
      model.transcript("user", "What games can you play?", 1100, 1600);
      model.transcript("assistant", "Sammy Hoops is basketball.", 1800, 2600);
      await new Promise<void>((resolve) => setImmediate(resolve));
      model.transcript("user", "Let's play that basketball one.", 2900, 3500);
      model.audio(Buffer.alloc(3200, 5)); // Speculative spoken acknowledgement is held.
      await appending.promise;
      model.delegate("pick-game", 3600); // A late event cannot execute the command twice.
      assert.deepEqual(events, ["audio"]);
      allowDrain.resolve();
      await launched.promise;
      assert.deepEqual(events, ["audio", "drained", "game"]);
    } finally {
      await call.stop();
    }
  },
);

test("manual Twenty Questions waits for session readiness and starts through the game handler", async () => {
  const provider = deferred<LiveCallbacks>(),
    spoken = deferred<string>();
  const events: string[] = [];
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      device: { startQuestions: true, games: { questions: true, swims: true, hoops: true } },
      event: (type) => events.push(type),
      playback: devicePlayback(
        () => {},
        () => {},
      ),
      finish: (reason) => assert.fail(reason),
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => "{}",
      saveDeviceSpeech: async () => {},
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async (_hash, _call, _id, question, notify, _context, _alert, route) => {
        assert.equal(question, "Let's play Twenty Questions.");
        assert.equal(route, "game");
        notify!({ game: { gamePhase: "ready", gameCount: 0, gameText: "Think of anything!" } });
        return "Think of anything and say ready.";
      },
      openAISpeech: async () => null,
      connectLive: (start, callbacks) => {
        assert.match(start.session.input.at(-1)!.content[0].text, /tapped Twenty Questions/);
        provider.resolve(callbacks);
        return {
          audio: () => {},
          close: async () => {},
          context: () => {},
          result: (id, text) => {
            assert.equal(id, null);
            spoken.resolve(text);
          },
        };
      },
    },
  );
  try {
    const model = await provider.promise;
    assert.deepEqual(events, []);
    model.ready();
    assert.equal(await spoken.promise, "Think of anything and say ready.");
    assert.deepEqual(events, ["call.ready", "device.game"]);
  } finally {
    await call.stop();
  }
});

test(
  "a clear alert request uses the scoped tool path even if the voice model answers directly",
  { timeout: 3000 },
  async () => {
    const provider = deferred<LiveCallbacks>(),
      spoken = deferred<string>();
    const events: string[] = [];
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        event: (type) => events.push(type),
        playback: devicePlayback(
          () => {},
          () => assert.fail("a speculative timer confirmation escaped"),
        ),
        finish: (reason) => assert.fail(reason),
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        saveDeviceSpeech: async () => {},
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        understandTurn: async () => ({ plan: { kind: "timer", seconds: 300 } }),
        delegateDeviceCall: async (_hash, _call, _id, question, _notify, _context, onAlert, route) => {
          assert.equal(question, "Please set a five minute timer.");
          assert.equal(route, "alert");
          onAlert!();
          return "I started your 5-minute timer.";
        },
        openAISpeech: async () => null,
        connectLive: (_start, callbacks) => {
          provider.resolve(callbacks);
          return {
            audio: () => {},
            close: async () => {},
            context: () => {},
            result: (id, text) => {
              assert.equal(id, null);
              spoken.resolve(text);
            },
          };
        },
      },
    );
    try {
      const model = await provider.promise;
      model.ready();
      model.transcript("user", "Please set a five minute timer.", 1000, 2000);
      model.audio(Buffer.alloc(3200, 5));
      model.audio(Buffer.alloc(15360));
      assert.equal(await spoken.promise, "I started your 5-minute timer.");
      assert.deepEqual(events, ["call.ready", "device.schedule.refresh"]);
    } finally {
      await call.stop();
    }
  },
);

test("primary Live WebSocket handshake, PCM and transcript, client result, graceful close and cumulative usage", async (t) => {
  const net = await network();
  t.after(net.stop);
  const peer = once(net.server, "connection");
  const startup = liveStartup("Sammy", "{}", "balanced", 100);
  const ready = deferred<void>();
  const audio = deferred<Buffer>();
  const transcript = deferred<unknown[]>();
  const delegate = deferred<string>();
  const usage: unknown[] = [];
  const closed = deferred<LiveClose>();
  const session = connectLive(
    startup,
    {
      ready: ready.resolve,
      audio: audio.resolve,
      transcript: (...args) => transcript.resolve(args),
      delegate: (id) => delegate.resolve(id),
      usage: (...args) => usage.push(...args),
      closed: closed.resolve,
    },
    "test",
    () => new WebSocket(net.url),
  );
  const [ws] = (await peer) as [WebSocket];
  const frames = on(ws, "message");
  const next = async () => JSON.parse((await frames.next()).value![0].toString());
  assert.deepEqual(await next(), startup);
  const send = (type: string, detail: object = {}) => ws.send(JSON.stringify({ type, ...detail }));
  send("session.started");
  await ready.promise;
  const pcm = Buffer.from([0, 0, 4, 0, 8, 0]);
  session.audio(pcm);
  assert.equal((await next()).audio, pcm.toString("base64"));
  send("session.output_audio.delta", { delta: pcm.toString("base64") });
  assert.deepEqual(await audio.promise, pcm);
  send("session.output_transcript.delta", { delta: "missing timing" });
  send("session.output_transcript.delta", { delta: " yes", start_ms: 20, end_ms: 120 });
  assert.deepEqual(await transcript.promise, ["assistant", " yes", 20, 120]);
  send("session.delegation.created", { offset_ms: 200, delegation: { id: "task" } });
  session.result(await delegate.promise, "Done");
  const silence = await next();
  assert.equal(silence.type, "session.thinking.append");
  assert.equal(silence.content, "");
  assert.equal(silence.delegation_id, "task");
  const receipt = await next();
  assert.equal(receipt.type, "session.commentary.append");
  assert.equal(receipt.content, "Done");
  assert.equal(receipt.delegation_id, "task");
  send("session.usage.updated", { usage: { seconds: 10 } });
  const closing = session.close();
  assert.equal((await next()).type, "session.close");
  send("session.closed", { reason: "close_requested", usage: { seconds: 12 } });
  await closing;
  assert.equal((await closed.promise).reason, "close_requested");
  assert.deepEqual(usage, [12, true]);
  await frames.return?.();
});

test(
  "Live sends each transcript event once without asking for a second opinion on every word",
  { timeout: 3000 },
  async (t) => {
    const net = await network();
    t.after(net.stop);
    const peer = once(net.server, "connection");
    const seen: string[] = [];
    const finished = deferred<void>();
    const session = connectLive(
      liveStartup("Sammy", "{}", "balanced", 100),
      {
        ready() {},
        audio() {},
        closed() {},
        delegate: () => finished.resolve(),
        transcript: (_speaker, text) => seen.push(text),
      },
      "",
      () => new WebSocket(net.url),
    );
    const [ws] = (await peer) as [WebSocket];
    const frames = on(ws, "message");
    const next = async () => JSON.parse((await frames.next()).value![0].toString());
    const send = (type: string, fields = {}) => ws.send(JSON.stringify({ type, ...fields }));
    const start = (await next()).session;
    assert.equal(start.delegation.type, "client");
    assert.equal(start.triggers, undefined);
    send("session.started");
    for (const event_id of ["evt1", "evt1", "evt2"])
      send("session.input_transcript.delta", { event_id, start_ms: 0, end_ms: 900, delta: "hello" });
    send("session.delegation.created", { offset_ms: 910, delegation: { id: "still-client" } });
    await finished.promise;
    assert.deepEqual(seen, ["hello", "hello"]);
    assert.equal((await next()).type, "session.thinking.append");
    const closing = session.close();
    send("session.closed", { usage: { seconds: 1 } });
    await closing;
    await frames.return?.();
  },
);

test("rejecting a required permission update ends the live session", { timeout: 3000 }, async (t) => {
  const net = await network();
  t.after(net.stop);
  const peer = once(net.server, "connection");
  const ready = deferred<void>(),
    closed = deferred<LiveClose>();
  const session = connectLive(
    liveStartup("Sammy", "{}", "balanced", 100),
    {
      ready: ready.resolve,
      audio: () => {},
      transcript: () => {},
      delegate: () => {},
      closed: closed.resolve,
    },
    "test",
    () => new WebSocket(net.url),
  );
  const [ws] = (await peer) as [WebSocket];
  const frames = on(ws, "message");
  const next = async () => JSON.parse((await frames.next()).value![0].toString());
  await next();
  ws.send(JSON.stringify({ type: "session.started" }));
  await ready.promise;
  session.context("New reviewed record.");
  const optional = await next();
  const reject = (id: string) =>
    ws.send(JSON.stringify({ type: "error", error: { code: "invalid_event", client_event_id: id } }));
  session.context("Another record from the same update.");
  const second = await next();
  reject(optional.event_id);
  reject(second.event_id);
  session.context("Updated capabilities for this call.", true);
  const required = await next();
  reject(required.event_id);
  assert.equal((await closed.promise).reason, "invalid_event");
  await frames.return?.();
});

test(
  "a healthy call continues after rejected and unacknowledged memory and clock updates without replay",
  { timeout: 6000 },
  async (t) => {
    const net = await network();
    t.after(net.stop);
    const peer = once(net.server, "connection");
    const ready = deferred<void>(),
      finished = deferred<string | undefined>();
    const id = randomUUID();
    let socket: WebSocket;
    let now = Date.now(),
      current = JSON.stringify({ facts: [] }),
      reads = 0;
    t.mock.method(Date, "now", () => now);
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        event: (event) => {
          if (event === "call.ready") ready.resolve();
        },
        finish: finished.resolve,
        playback: devicePlayback(
          () => {},
          () => {},
        ),
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => {
          reads++;
          return current;
        },
        sammyPersonality,
        reviewStreamingReply: async () => "allowed",
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async () => {},
        openAISpeech: async () => null,
        connectLive: (start, callbacks, profile) =>
          connectLive(
            start,
            { ...callbacks, usage: undefined },
            profile,
            () => (socket = new WebSocket(net.url)),
          ),
      },
    );
    const [ws] = (await peer) as [WebSocket];
    const updates: { event_id: string; content: string }[] = [];
    ws.on("message", (data) => {
      const event = JSON.parse(data.toString());
      if (event.type === "session.thinking.append") updates.push(event);
    });
    const send = (event: object) => ws.send(JSON.stringify(event));
    // The transcript and ping can share a read. The first pong may precede
    // the async context read. A second round trip includes its continuation.
    async function flush() {
      for (let i = 0; i < 2; i++) {
        const pong = once(ws, "pong");
        ws.ping();
        await pong;
      }
    }
    let offset = 0;
    async function refresh() {
      now += 3000;
      offset += 5000;
      send({
        type: "session.input_transcript.delta",
        delta: "And then?",
        start_ms: offset,
        end_ms: offset + 300,
      });
      await flush();
    }
    try {
      await once(ws, "message");
      send({ type: "session.started" });
      await ready.promise;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      current = JSON.stringify({ facts: [{ id, text: "My dog is Pip." }] });
      await refresh();
      assert.match(updates[0].content, /Pip/);
      send({ type: "session.thinking.appended", client_event_id: updates[0].event_id });

      current = JSON.stringify({ facts: [{ id, text: "My dog is Pippa." }] });
      await refresh();
      assert.match(updates[1].content, /Pippa/);
      // No acknowledgement. Pass the former timeout and refresh normally.
      t.mock.timers.tick(3100);
      await refresh();
      assert.equal(updates.length, 2);
      assert.equal(reads, 4, "one startup read and one per refresh");

      current = JSON.stringify({ facts: [] });
      await refresh();
      assert.match(updates[2].content, /removedMemory/);
      send({ type: "error", error: { code: "invalid_event", client_event_id: updates[2].event_id } });
      t.mock.timers.tick(3100);
      await refresh();
      assert.equal(updates.length, 3, "a rejected removal does not trigger a resend");
      assert.equal(reads, 6);

      const clock = { localDate: "2026-12-21", localTime: "Monday 00:00 GMT-5 America/New_York" };
      current = JSON.stringify({ facts: [], ...clock });
      await refresh();
      assert.deepEqual(JSON.parse(updates[3].content), clock);
      send({ type: "error", error: { code: "invalid_event", client_event_id: updates[3].event_id } });
      await refresh();
      assert.equal(updates.length, 4, "no second clock hint for the same minute");
      const busy = t.mock.getter(socket!, "bufferedAmount", () => 128_001);
      current = JSON.stringify({ facts: [], ...clock, localTime: "Monday 00:01 GMT-5 America/New_York" });
      await refresh();
      busy.mock.restore();
      assert.equal(updates.length, 4, "skip the hint on a congested audio socket");
      const frame = once(ws, "message");
      call.audio(Buffer.alloc(640));
      assert.equal(JSON.parse((await frame)[0].toString()).type, "session.input_audio.append");

      // A real session failure still ends the call.
      send({ type: "error", error: { code: "server_error", client_event_id: updates[1].event_id } });
      assert.equal(await finished.promise, "provider_disconnected");
    } finally {
      t.mock.timers.reset();
      ws.terminate();
      await call.stop("provider_disconnected");
    }
  },
);

test(
  "a failed transport before session.start gets one retry, and a running session failure does not",
  { timeout: 3000 },
  async () => {
    const first = deferred<LiveCallbacks>(),
      second = deferred<LiveCallbacks>(),
      finished = deferred<string>();
    let attempts = 0;
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        event: () => {},
        finish: (reason) => finished.resolve(reason!),
        playback: devicePlayback(
          () => {},
          () => {},
        ),
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async () => {},
        openAISpeech: async () => null,
        connectLive: (_start, callbacks) => {
          (++attempts === 1 ? first : second).resolve(callbacks);
          return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
        },
      },
    );
    try {
      (await first.promise).closed({ reason: "ECONNRESET", code: 1006, ready: false, retryable: true });
      const retried = await second.promise;
      retried.ready();
      retried.closed({ reason: "connection_lost", code: 1006, ready: true, retryable: false });
      assert.equal(await finished.promise, "provider_disconnected");
      assert.equal(attempts, 2);
    } finally {
      await call.stop();
    }
  },
);

for (const rejectedAttempt of [1, 2])
  test("a revoked Live prompt cannot reach provider dial " + rejectedAttempt, { timeout: 3000 }, async () => {
    const first = deferred<LiveCallbacks>(),
      denied = deferred<void>();
    let checks = 0,
      attempts = 0;
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        event: () => {},
        finish: () => {},
        playback: devicePlayback(
          () => {},
          () => {},
        ),
        confirmAccess: async () => {
          if (++checks < rejectedAttempt) return true;
          denied.resolve();
          return false;
        },
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async () => {},
        openAISpeech: async () => null,
        connectLive: (_start, callbacks) => {
          attempts++;
          first.resolve(callbacks);
          return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
        },
      },
    );
    try {
      if (rejectedAttempt === 2)
        (await first.promise).closed({ reason: "ECONNRESET", code: 1006, ready: false, retryable: true });
      await denied.promise;
      await sleep(0);
      assert.equal(checks, rejectedAttempt);
      assert.equal(attempts, rejectedAttempt - 1);
    } finally {
      await call.stop("context_changed");
    }
  });

test("only a matching board receipt confirms a local game command", { timeout: 3000 }, async (t) => {
  const net = await network();
  t.after(net.stop);
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
    games: false,
    game: undefined,
  };
  const events: string[] = [];
  const lost = deferred<void>();
  t.mock.method(console, "info", (line: string) => {
    const { event, callId } = JSON.parse(line);
    events.push(event);
    if (event === "game_unconfirmed" && callId === last) lost.resolve();
  });
  const last = randomUUID();
  net.server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      note: () => assert.fail(),
      call: (io) => {
        io.event("device.game", { name: "sammy_hoops", afterPlayback: true });
        return { audio: () => {}, stop: async () => {} };
      },
    }),
  );
  const board = new WebSocket(net.url);
  const next = async () => JSON.parse((await once(board, "message"))[0].toString());
  assert.equal((await next()).type, "ready");
  for (const [program, reason, expected] of [
    ["sammy_hoops", "game_started", "game_started"],
    ["sammy_hoops", "game_unavailable", "game_unavailable"],
    ["sammy_swims", "game_started", "game_unconfirmed"],
  ]) {
    const id = randomUUID();
    events.length = 0;
    board.send(JSON.stringify({ type: "call.start", id }));
    assert.deepEqual(await next(), { type: "device.game", id, name: "sammy_hoops", afterPlayback: true });
    assert.deepEqual(
      events.filter((e) => e?.startsWith("game_")),
      ["game_command_sent"],
    );
    board.send(JSON.stringify({ type: "call.end", id, program, reason }));
    assert.equal((await next()).type, "call.ended");
    assert.deepEqual(
      events.filter((e) => e?.startsWith("game_")),
      ["game_command_sent", expected],
    );
  }
  events.length = 0;
  board.send(JSON.stringify({ type: "call.start", id: last }));
  assert.equal((await next()).type, "device.game");
  board.terminate();
  await lost.promise;
  assert.deepEqual(
    events.filter((e) => e?.startsWith("game_")),
    ["game_command_sent", "game_unconfirmed"],
  );
});

test(
  "an abrupt socket loss settles a call once and a new link waits for a fresh press",
  { timeout: 5000 },
  async (t) => {
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const stopped = deferred<void>(),
      input = deferred<void>();
    const starts: string[] = [],
      reasons: (string | undefined)[] = [];
    const logs: Record<string, unknown>[] = [];
    t.mock.method(console, "info", (line: string) => {
      logs.push(JSON.parse(line));
    });
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => binding,
        note: () => assert.fail(),
        call: (io) => {
          starts.push(io.id);
          io.event("call.ready");
          return {
            audio: () => input.resolve(),
            stop: async (reason) => {
              reasons.push(reason);
              stopped.resolve();
            },
          };
        },
      }),
    );
    const initial = new WebSocket(net.url);
    const next = async (device: WebSocket) => JSON.parse((await once(device, "message"))[0].toString()).type;
    assert.equal(await next(initial), "ready");
    const id = randomUUID();
    initial.send(JSON.stringify({ type: "call.start", id }));
    assert.equal(await next(initial), "call.ready");
    initial.send(Buffer.alloc(640));
    await input.promise;
    initial.terminate();
    await stopped.promise;
    const report = logs.find((row) => row.event === "socket_close" && row.actionId === id);
    assert.equal(report?.reason, "transport_closed");
    assert.equal(report?.pcmBytes, 640);
    assert.equal(typeof report?.lastAudioMs, "number");
    const reconnected = new WebSocket(net.url);
    assert.equal(await next(reconnected), "ready");
    assert.deepEqual(starts, [id]);
    assert.deepEqual(reasons, ["disconnected"]);
    const fresh = randomUUID();
    reconnected.send(JSON.stringify({ type: "call.start", id: fresh }));
    assert.equal(await next(reconnected), "call.ready");
    assert.deepEqual(starts, [id, fresh]);
    reconnected.send(
      JSON.stringify({ type: "call.end", id: fresh, reason: "mic_stalled", micRestarts: 1, micFailed: 1 }),
    );
    assert.equal(await next(reconnected), "call.ended");
    const end = logs.find((row) => row.event === "board_ended" && row.callId === fresh);
    assert.deepEqual([end?.reason, end?.micRestarts, end?.micFailed], ["mic_stalled", 1, 1]);
    reconnected.close();
  },
);

test("warm connection opens no model, validates again on action, preserves early note PCM and suppresses stale replies", async (t) => {
  const net = await network();
  t.after(net.stop);
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
    games: false,
    game: undefined,
  };
  let admitted = 0,
    notes = 0,
    calls = 0,
    received = 0;
  const unblock = deferred<void>();
  const failed = deferred<void>();
  let late!: () => void;
  net.server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => {
        admitted++;
        await unblock.promise;
        return binding;
      },
      note: (io) => {
        notes++;
        let submitted = false;
        const send = () => {
          submitted = true;
          io.event("note.accepted");
        };
        late = () => io.event("note.done");
        return {
          audio: (pcm) => {
            received += pcm.length;
          },
          get submitted() {
            return submitted;
          },
          send,
          stop: () => undefined,
        };
      },
      call: (io) => {
        calls++;
        io.event("call.ready");
        return {
          audio: () => {},
          stop: async () => {
            failed.resolve();
          },
        };
      },
    }),
  );
  const device = new WebSocket(net.url);
  const events = on(device, "message");
  const next = async () => JSON.parse((await events.next()).value![0].toString());
  assert.deepEqual(await next(), { type: "ready", mediaFlow: 1, noteCodec: "ima-adpcm-v1" });
  assert.equal(admitted + notes + calls, 0);
  const noteId = randomUUID(),
    callId = randomUUID();
  const send = (type: string, id?: string) => device.send(JSON.stringify({ type, id }));
  send("note.start", noteId);
  for (let i = 0; i < 12; i++) device.send(Buffer.alloc(8192));
  send("note.send", noteId);
  send("ping");
  assert.equal((await next()).type, "pong");
  unblock.resolve();
  assert.equal((await next()).type, "note.accepted");
  assert.equal(received, 12 * 8192);
  send("call.start", callId);
  assert.equal((await next()).type, "call.ready");
  device.send(Buffer.alloc(640));
  late();
  send("ping");
  assert.equal((await next()).type, "pong");
  send("call.end", callId);
  assert.equal((await next()).type, "call.ended");
  assert.deepEqual([admitted, notes, calls], [2, 1, 1]);
  await failed.promise;
  await events.return?.();
  device.terminate();
});

test(
  "a failed capture selects the revalidated voice without starting another action",
  { timeout: 3000 },
  async (t) => {
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    let sends = 0;
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => ({ ...binding, voice: "af_nova" as const }),
        note: (io) => ({
          audio: () => {},
          submitted: false,
          send: () => {
            sends++;
            io.finish("no_speech");
          },
          stop: () => undefined,
        }),
        call: () => assert.fail("Unexpected call"),
      }),
    );
    const device = new WebSocket(net.url);
    const messages = on(device, "message");
    const next = async () => JSON.parse((await messages.next()).value![0].toString());
    assert.equal((await next()).type, "ready");
    const id = randomUUID();
    device.send(JSON.stringify({ type: "note.start", id }));
    device.send(JSON.stringify({ type: "note.send", id }));
    assert.deepEqual(await next(), { id, type: "error", reason: "no_speech", feedbackVoice: "sage" });
    assert.equal(sends, 1);
    await messages.return?.();
    device.terminate();
  },
);

test(
  "bedtime on a warm socket revalidates the binding and reports the household end time",
  { timeout: 3000 },
  async (t) => {
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    let queries = 0,
      sessions = 0;
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => ({
          ...binding,
          quiet: ++queries > 1,
          quietChange: Date.now() + 40,
          resumes: "7:15 AM",
        }),
        note: () => assert.fail("A new note was admitted during quiet hours"),
        call: (io) => {
          sessions++;
          io.event("call.ready");
          io.quiet!.addEventListener("abort", () => io.finish("quiet_hours"));
          return { audio: () => {}, stop: async () => {} };
        },
      }),
    );
    const device = new WebSocket(net.url);
    const events = on(device, "message");
    const next = async () => JSON.parse((await events.next()).value![0].toString());
    assert.equal((await next()).type, "ready");
    const id = randomUUID();
    device.send(JSON.stringify({ type: "call.start", id }));
    assert.equal((await next()).type, "call.ready");
    assert.deepEqual(await next(), { id, type: "call.closing", reason: "quiet_hours", until: "7:15 AM" });
    assert.deepEqual(await next(), { id, type: "error", reason: "quiet_hours", until: "7:15 AM" });
    assert.equal((await next()).type, "call.ended");
    const noteId = randomUUID();
    device.send(JSON.stringify({ type: "note.start", id: noteId }));
    assert.deepEqual(await next(), { id: noteId, type: "error", reason: "quiet_hours", until: "7:15 AM" });
    assert.equal(sessions, 1);
    await events.return?.();
    device.terminate();
  },
);

test("bedtime drains a live answer and stops forwarding microphone audio", { timeout: 5000 }, async () => {
  const ready = deferred<LiveCallbacks>(),
    finished = deferred<string>();
  const quiet = new AbortController(),
    uplink: Buffer[] = [],
    spoken: Buffer[] = [],
    saved: string[] = [];
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      quiet: quiet.signal,
      event: () => {},
      finish: (reason) => finished.resolve(reason!),
      playback: devicePlayback(
        () => {},
        (pcm) => spoken.push(pcm),
      ),
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async (_hash, _call, _id, speaker, text, state) => {
        if (state === "complete") saved.push(speaker + ":" + text);
      },
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: (pcm) => uplink.push(pcm), close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  try {
    const cb = await ready.promise;
    cb.ready();
    call.audio(Buffer.alloc(640, 5));
    cb.transcript("assistant", "Good", 0, 500);
    cb.audio(Buffer.alloc(1280, 7));
    quiet.abort();
    call.audio(Buffer.alloc(640, 5));
    cb.transcript("user", "New request", 600, 700);
    cb.transcript("assistant", " night.", 500, 900);
    cb.audio(Buffer.alloc(1280, 9));
    cb.audio(Buffer.alloc(15360));
    assert.equal(await finished.promise, "quiet_hours");
    assert.deepEqual(uplink.at(-1), Buffer.alloc(640));
    assert.ok(Buffer.concat(spoken).includes(9));
  } finally {
    await call.stop("quiet_hours");
  }
  assert.deepEqual(saved, ["assistant:Good night."]);
});

test("quiet hours wait through a long last answer and drain a missing end marker", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100_000 });
  const ready = deferred<LiveCallbacks>(),
    quiet = new AbortController();
  const finished: string[] = [],
    frames: string[] = [];
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      quiet: quiet.signal,
      event: () => {},
      finish: (reason) => finished.push(reason!),
      playback: {
        append: async () => {},
        end: async () => {
          frames.push("end");
        },
        stop: () => {},
        busy: false,
        pendingBytes: 0,
      },
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async () => {},
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  try {
    const cb = await ready.promise;
    cb.ready();
    call.audio(Buffer.alloc(640, 5)); // speech already reached Live before the boundary
    quiet.abort();
    for (let second = 0; second < 42; second++) {
      t.mock.timers.tick(1000);
      cb.audio(Buffer.alloc(640, 5));
    }
    assert.deepEqual(finished, []);
    assert.deepEqual(frames, []);
    for (let second = 0; second < 5; second++) t.mock.timers.tick(1000);
    assert.deepEqual(frames, ["end"]);
    t.mock.timers.tick(1000);
    assert.deepEqual(finished, ["quiet_hours"]);
  } finally {
    await call.stop("quiet_hours");
  }
});

test(
  "a long pause after a separator never starts a blank turn or removes the following words",
  { timeout: 3000 },
  async () => {
    const provider = deferred<LiveCallbacks>();
    const checked: string[] = [],
      completed: string[] = [],
      ended: string[] = [];
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        event: () => {},
        finish: (reason) => ended.push(reason!),
        playback: devicePlayback(
          () => {},
          () => {},
        ),
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        delegateDeviceCall: async () => "OK",
        reviewStreamingReply: async (text) => {
          checked.push(text);
          return text.trim() ? "allowed" : "declined";
        },
        saveDeviceSpeech: async (_hash, _call, _id, role, text, state) => {
          if (state === "complete") completed.push(role + ":" + text);
        },
        openAISpeech: async () => null,
        connectLive: (_start, cb) => {
          provider.resolve(cb);
          return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
        },
      },
    );
    try {
      const cb = await provider.promise;
      cb.ready();
      cb.transcript("user", " ", 0, 100);
      cb.transcript("assistant", "Ignored unsolicited opening", 100, 400);
      cb.transcript("user", "How are you?", 500, 700);
      cb.transcript("assistant", "\n", 800, 900);
      await sleep(410);
      assert.deepEqual(checked, []);
      cb.transcript("assistant", "Doing", 1300, 1400);
      cb.transcript("assistant", " ", 1400, 1500);
      cb.transcript("assistant", "well!", 1500, 1700);
      cb.transcript("assistant", " ", 5000, 5200);
    } finally {
      await call.stop("ended");
    }
    assert.deepEqual(ended, []);
    assert.deepEqual(checked, ["Doing well!"]);
    assert.deepEqual(completed.sort(), ["assistant:Doing well!", "user:How are you?"]);
  },
);

test("review withdrawal stops queued audio and persists a tombstone before finalizing the call", async () => {
  let evidence: Parameters<typeof import("../lib/device-conversation").saveDeviceSpeech>[6];
  const ready = deferred<LiveCallbacks>();
  const traces: string[] = [];
  const finish = deferred<string>();
  const frames: string[] = [],
    writes: string[] = [];
  const pcm = Buffer.alloc(9600, 4);
  const playback = devicePlayback(
    (type) => frames.push(type),
    () => frames.push("pcm"),
  );
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      trace: (event, details) => traces.push(JSON.stringify({ event, details })),
      event: () => {},
      finish: (reason) => finish.resolve(reason!),
      playback,
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {
        writes.push("end");
      },
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => ({
        verdict: "declined",
        category: "dangerous",
        reviewer: "fixture",
        quote: "Something the review rejects.",
        reason: "An owner-only explanation.",
      }),
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async (_hash, _call, _id, speaker, _text, state, review) => {
        if (review) evidence = review;
        writes.push(speaker + ":" + state);
      },
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  const cb = await ready.promise;
  cb.transcript("user", "What happened?", 0, 500);
  cb.transcript("assistant", "Something the review rejects.", 600, 1400);
  cb.audio(pcm);
  assert.equal(await finish.promise, "response_removed");
  // Late packets can arrive before a close handshake completes.
  cb.audio(pcm);
  cb.transcript("assistant", "Late words", 1800, 2700);
  await call.stop("response_removed");
  const stop = frames.lastIndexOf("reply.stop");
  assert.ok(stop >= 0);
  assert.equal(frames.slice(stop).includes("pcm"), false);
  assert.ok(writes.includes("assistant:withdrawn"));
  assert.equal(evidence?.question, "What happened?");
  assert.equal(evidence?.reply.checked, "Something the review rejects.");
  assert.equal(evidence?.reply.flag.category, "dangerous");
  assert.equal(evidence?.reply.flag.reason, "An owner-only explanation.");
  assert.match(traces.join(" "), /"verdict":"declined"/);
  assert.doesNotMatch(traces.join(" "), /owner-only|dangerous|Something the review rejects|What happened/);
  assert.equal(writes.includes("assistant:complete"), false);
  assert.equal(writes.at(-1), "end");
});

test(
  "live speech continues through slow review, a caption gap, and reviewer outage",
  { timeout: 3000 },
  async () => {
    const ready = deferred<LiveCallbacks>(),
      reviewing = deferred<void>();
    const during = deferred<void>(),
      after = deferred<void>(),
      unavailable = deferred<void>();
    const review = deferred<"unavailable">();
    const sent: number[] = [],
      finished: (string | undefined)[] = [];
    const playback = devicePlayback(
      () => {},
      (frame) => {
        sent.push(frame[0]);
        if (frame[0] === 4) during.resolve();
        if (frame[0] === 5) after.resolve();
      },
      { leadMs: 4000 },
    );
    const call = deviceCall(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        playback,
        event: () => {},
        finish: (reason) => finished.push(reason),
        trace: (event, details) => {
          if (event === "review_verdict" && details?.verdict === "unavailable") unavailable.resolve();
        },
      },
      {
        startDeviceCall: async () => {},
        endDeviceCall: async () => {},
        deviceContext: async () => "{}",
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: () => {
          reviewing.resolve();
          return review.promise;
        },
        delegateDeviceCall: async () => "OK",
        saveDeviceSpeech: async () => {},
        openAISpeech: async () => null,
        connectLive: (_start, callbacks) => {
          ready.resolve(callbacks);
          return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
        },
      },
    );
    try {
      const model = await ready.promise;
      model.ready();
      call.audio(Buffer.alloc(1280, 4));
      model.transcript("assistant", "One sentence begins here.", 0, 500);
      model.audio(Buffer.alloc(1280, 1));
      await reviewing.promise;
      model.transcript("assistant", " A natural continuation.".repeat(20), 500, 2500);
      model.audio(Buffer.alloc(51_200, 3)); // More than the old 48 KB caption limit.
      model.audio(Buffer.alloc(1280, 4));
      await during.promise;
      assert.deepEqual(finished, []);
      review.resolve("unavailable");
      await unavailable.promise;
      model.audio(Buffer.alloc(1280, 5));
      await after.promise;
      assert.deepEqual([sent[0], ...sent.slice(-2)], [1, 4, 5]);
      assert.deepEqual(finished, []);
    } finally {
      review.resolve("unavailable");
      await call.stop();
    }
  },
);

test("playback cancellation drops buffered chunks and permits an independent next generation", async () => {
  const events: string[] = [];
  const play = devicePlayback(
    (type, id) => events.push(type + id),
    (frame) => events.push(String(frame[0])),
  );
  const old = play.append("old", Buffer.alloc(4800, 4));
  await sleep(4);
  play.stop();
  await play.append("new", Buffer.alloc(20, 9));
  await play.end("new");
  await old;
  assert.deepEqual(events, ["reply.startold", "4", "reply.stopold", "reply.startnew", "9", "reply.endnew"]);
});

test("a busy profile declines the voice note before transcription or while accepting it", async () => {
  const { deviceNote } = await import("./device-note");
  const { DeviceRequestBusy } = await import("../lib/device-conversation");
  for (const early of [true, false]) {
    const reasons: (string | undefined)[] = [];
    const finished = deferred<void>();
    let transcriptions = 0;
    const note = deviceNote(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        playback: devicePlayback(
          () => {},
          () => {},
        ),
        event: () => assert.fail("A busy note must never be acknowledged"),
        finish: (reason) => {
          reasons.push(reason);
          finished.resolve();
        },
      },
      {
        reserveDeviceNote: async () => (early ? 409 : 201),
        cancelVoice: async () => ({ status: 204 }),
        transcribeRecording: async () => {
          transcriptions++;
          return "Make a bookmark";
        },
        submitDeviceNote: async () => {
          throw new DeviceRequestBusy();
        },
        renderNoteSpeech: async () => assert.fail("No answer should play"),
      },
    );
    note.audio(Buffer.alloc(32_000, 4));
    note.send();
    await finished.promise;
    await note.stop();
    assert.equal(transcriptions, early ? 0 : 1);
    assert.deepEqual(reasons, ["busy"]);
  }
});

for (const outcome of ["withdrawn", "unavailable"] as const)
  test("submitted note speaks once when review is " + outcome, async () => {
    const { DEVICE_NOTE_MAX_BYTES, deviceNote } = await import("./device-note");
    const durationBytes = outcome === "withdrawn" ? 30 * 32_000 : DEVICE_NOTE_MAX_BYTES;
    const speaking = deferred<void>(),
      complete = deferred<void>();
    const said: string[] = [],
      events: string[] = [];
    let transcribed = 0,
      cancellations = 0;
    const profile = randomUUID();
    const note = deviceNote(
      {
        id: randomUUID(),
        profile,
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        playback: devicePlayback(
          (type) => events.push(type),
          () => {
            events.push("pcm");
            speaking.resolve();
          },
        ),
        event: (type, detail) => {
          events.push(type);
          if (type === "note.done")
            assert.deepEqual(detail, outcome === "withdrawn" ? { audio: "removed" } : undefined);
        },
        finish: () => complete.resolve(),
      },
      {
        reserveDeviceNote: async () => 201,
        cancelVoice: async () => {
          cancellations++;
          return { status: 204 };
        },
        transcribeRecording: async (pcm, actualProfile, signal) => {
          assert.equal(actualProfile, profile);
          assert.equal(signal.aborted, false);
          transcribed += pcm.length;
          assert.equal(pcm.readInt16LE(pcm.length - 2), 9876);
          return "A note";
        },
        renderNoteSpeech: async (text, _voice, signal, _speed, deliver) => {
          said.push(text);
          for (let i = 0; i < 4 && !signal.aborted; i++) await deliver(Buffer.alloc(1280, 5));
        },
        submitDeviceNote: async (_hash, _id, question, _signal, preview, decline, _game, accepted) => {
          assert.equal(question, "A note");
          accepted!();
          preview!("Hello.", false);
          preview!("Hello. Another sentence started", false);
          await speaking.promise;
          if (outcome === "withdrawn") {
            decline!();
            return "Response removed.";
          }
          await sleep(50);
          assert.ok(!events.includes("reply.stop"));
          return "Hello.";
        },
      },
    );
    for (let offset = 0; offset < durationBytes; offset += 2048) {
      const frame = Buffer.alloc(Math.min(2048, durationBytes - offset), 5);
      if (offset + frame.length === durationBytes) frame.writeInt16LE(9876, frame.length - 2);
      note.audio(frame);
    }
    note.send();
    note.send(); // A cap-triggered send and release cannot submit twice.
    await complete.promise;
    await note.stop();
    assert.equal(cancellations, 0);
    assert.equal(transcribed, durationBytes);
    assert.deepEqual(said, ["Hello."]);
    assert.deepEqual(events, [
      "note.accepted",
      "reply.start",
      "pcm",
      ...(outcome === "withdrawn" ? ["reply.stop"] : ["pcm", "pcm", "pcm", "reply.end"]),
      "note.done",
    ]);
  });

test("a sent note can finish silently if bedtime falls during transcription", { timeout: 3000 }, async () => {
  const { deviceNote } = await import("./device-note");
  const quiet = new AbortController(),
    started = deferred<void>(),
    result = deferred<string>(),
    finished = deferred<string>();
  const events: string[] = [];
  let submitted = 0;
  const note = deviceNote(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      quiet: quiet.signal,
      playback: devicePlayback(
        () => {},
        () => {},
      ),
      event: (name) => events.push(name),
      finish: (r) => finished.resolve(r!),
    },
    {
      reserveDeviceNote: async () => 201,
      cancelVoice: async () => assert.fail("Already sent"),
      transcribeRecording: async () => {
        started.resolve();
        return result.promise;
      },
      prepareNoteSpeech: () => assert.fail("A quiet note must not open a speech connection"),
      renderNoteSpeech: async () => assert.fail("Bedtime should be quiet"),
      submitDeviceNote: async (_hash, _id, _question, _signal, preview, _decline, _game, accepted) => {
        submitted++;
        accepted!();
        preview!("Yes.", true);
        return "Yes.";
      },
    },
  );
  note.audio(Buffer.alloc(32_000, 4));
  note.send();
  await started.promise;
  quiet.abort();
  result.resolve("Finish my story.");
  assert.equal(await finished.promise, "quiet_hours");
  await note.stop();
  assert.equal(submitted, 1);
  assert.deepEqual(events, ["note.accepted"]);
});

test(
  "cancelling a voice note aborts transcription and discards even a late result",
  { timeout: 3000 },
  async () => {
    const { deviceNote } = await import("./device-note");
    const started = deferred<AbortSignal>(),
      result = deferred<string>(),
      finished = deferred<void>();
    let submitted = 0,
      cancelled = 0;
    const note = deviceNote(
      {
        id: randomUUID(),
        profile: randomUUID(),
        hash: Buffer.alloc(32),
        voice: "balanced",
        speed: 100,
        playback: devicePlayback(
          () => {},
          () => {},
        ),
        event: () => {},
        finish: () => finished.resolve(),
      },
      {
        reserveDeviceNote: async () => 201,
        cancelVoice: async () => {
          cancelled++;
          return { status: 204 };
        },
        transcribeRecording: async (_pcm, _profile, signal) => {
          started.resolve(signal);
          return result.promise;
        },
        renderNoteSpeech: async () => assert.fail("Cancelled note played audio"),
        submitDeviceNote: async () => {
          submitted++;
          return "Unexpected reply";
        },
      },
    );
    note.audio(Buffer.alloc(32_000, 4));
    note.send();
    const signal = await started.promise;
    await note.stop();
    assert.ok(signal.aborted);
    result.resolve("An abandoned note.");
    await finished.promise;
    assert.equal(submitted, 0);
    assert.equal(cancelled, 1);
  },
);

test("an active call receives same-thread additions and ends when records are removed", async (t) => {
  let now = 100000,
    snapshot = '{"files":[]}';
  t.mock.method(Date, "now", () => now);
  const ready = deferred<LiveCallbacks>(),
    update = deferred<string>(),
    finished = deferred<string>();
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      event: () => {},
      finish: (reason) => finished.resolve(reason!),
      playback: devicePlayback(
        () => {},
        () => {},
      ),
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => snapshot,
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async () => {},
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: () => {}, close: async () => {}, context: update.resolve, result: () => {} };
      },
    },
  );
  const cb = await ready.promise;
  cb.ready();
  now += 3000;
  snapshot = '{"files":[{"name":"garden.txt"}]}';
  cb.transcript("user", "Edit that file", 100, 750);
  assert.match(await update.promise, /garden\.txt/);
  now += 3000;
  snapshot = '{"files":[]}';
  cb.transcript("user", "A new request", 5000, 5900);
  assert.equal(await finished.promise, "context_changed");
  await call.stop("context_changed");
});

test("the note renderer sends each verified phrase in the selected profile voice", async () => {
  const { renderNoteSpeech } = await import("./device-note-speech");
  const chunks: Buffer[] = [],
    pcm = Buffer.alloc(2562, 4);
  await renderNoteSpeech(
    "Got it.",
    "am_onyx",
    new AbortController().signal,
    110,
    async (frame) => {
      chunks.push(frame);
    },
    "profile",
    async (text, preset, _signal, speed, profile) => {
      assert.equal(text, "Got it.");
      assert.equal(preset, "am_onyx");
      assert.equal(speed, 110);
      assert.equal(profile, "profile");
      return pcm;
    },
  );
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [1280, 1280, 2],
  );
  assert.deepEqual(Buffer.concat(chunks), pcm);
});

test("a later speaker can begin before the prior speaker's final word and punctuation arrive", async () => {
  const ready = deferred<LiveCallbacks>();
  const messages = new Map<string, { speaker: string; text: string }>();
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      event: () => {},
      finish: () => {},
      playback: devicePlayback(
        () => {},
        () => {},
      ),
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async (_hash, _call, id, speaker, text) => {
        messages.set(id, { speaker, text });
      },
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  const cb = await ready.promise;
  cb.transcript("user", "Just the", 100, 600);
  cb.transcript("assistant", "Mango", 1300, 1600);
  cb.transcript("user", " name.", 620, 900);
  cb.transcript("assistant", ".", 1600, 1640);
  await call.stop();
  assert.deepEqual(
    [...messages.values()].sort((a, b) => a.speaker.localeCompare(b.speaker)),
    [
      { speaker: "assistant", text: "Mango." },
      { speaker: "user", text: "Just the name." },
    ],
  );
});

test("normal segments drain in order and a later review can flush an already released DAC tail", async () => {
  const events: string[] = [],
    packets: number[] = [];
  const play = devicePlayback(
    (type, id) => events.push(type + ":" + id),
    (buf) => {
      packets.push(buf[0]);
    },
  );
  const first = play.append("a", Buffer.alloc(2560, 1));
  const endFirst = play.end("a");
  const second = play.append("b", Buffer.alloc(2560, 2));
  await play.end("b");
  await Promise.all([first, endFirst, second]);
  assert.deepEqual(packets, [1, 1, 2, 2]);
  assert.deepEqual(events, ["reply.start:a", "reply.end:a", "reply.start:b", "reply.end:b"]);
  play.stop();
  assert.equal(events.at(-1), "reply.stop:b");
});

test("a real silent pause and a delivery gap within one utterance preserve every decoded frame", async () => {
  const ready = deferred<LiveCallbacks>(),
    packets: Buffer[] = [],
    events: string[] = [];
  const play = devicePlayback(
    (type) => events.push(type),
    (frame) => packets.push(frame),
  );
  const call = deviceCall(
    {
      id: randomUUID(),
      profile: randomUUID(),
      hash: Buffer.alloc(32),
      voice: "balanced",
      speed: 100,
      event: () => {},
      finish: () => {},
      playback: play,
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      delegateDeviceCall: async () => "OK",
      saveDeviceSpeech: async () => {},
      openAISpeech: async () => null,
      connectLive: (_start, cb) => {
        ready.resolve(cb);
        return { audio: () => {}, close: async () => {}, context: () => {}, result: () => {} };
      },
    },
  );
  const cb = await ready.promise,
    one = Buffer.alloc(1280, 7),
    quiet = Buffer.alloc(9600),
    two = Buffer.alloc(1280, 9);
  call.audio(one);
  cb.audio(one);
  cb.audio(quiet);
  await sleep(350); // no provider packet means no additional silence evidence
  cb.audio(two);
  // A 20 ms quiet ending inside a longer provider delta can fall below
  // the mean threshold for the whole delta. It must survive the boundary.
  const pause = Buffer.alloc(460 * 32),
    ending = Buffer.alloc(120 * 32);
  for (let i = 30 * 32; i < 50 * 32; i += 2) ending.writeInt16LE(i % 4 ? 72 : -72, i);
  cb.audio(pause);
  cb.audio(ending);
  cb.audio(Buffer.alloc(15_360)); // a genuine 480 ms break
  cb.audio(one);
  cb.audio(Buffer.alloc(15_360));
  while (play.pendingBytes) await sleep(25);
  await sleep(50);
  await call.stop();
  assert.ok(
    Buffer.concat(packets).equals(
      Buffer.concat([one, quiet, two, pause, ending, Buffer.alloc(15360), one, Buffer.alloc(15360)]),
    ),
  );
  assert.deepEqual(events, ["reply.start", "reply.end", "reply.start", "reply.end", "reply.stop"]);
});

test("available PCM builds a bounded reserve shared by consecutive reply IDs", async () => {
  const sent: number[] = [],
    ids: string[] = [];
  const start = performance.now();
  const play = devicePlayback(
    (type, id) => ids.push(type + ":" + id),
    () => sent.push(performance.now() - start),
    { leadMs: 960, frameSamples: 1280 },
  );
  const first = play.append("one", Buffer.alloc(10 * 2560));
  const drained = play.end("one");
  const next = play.append("two", Buffer.alloc(10 * 2560));
  await first;
  assert.equal(sent.length, 10);
  assert(sent[9] < 200, "first 800 ms of available PCM should enter the jitter buffer promptly");
  await next;
  assert.equal(sent.length, 20);
  assert(sent[19] >= 600, "new reply reused the existing 960 ms reserve");
  assert.deepEqual(ids, ["reply.start:one", "reply.end:one", "reply.start:two"]);
  play.stop();
  await drained;
});

test("fixed downlink packets carry uneven deltas and the final partial packet in order", async () => {
  const frames: Buffer[] = [];
  const events: number[] = [];
  const play = devicePlayback(
    () => events.push(frames.length),
    (frame) => frames.push(frame),
    { fixedFrames: true, leadMs: 800 },
  );
  const pcm = Buffer.concat([Buffer.alloc(3200, 1), Buffer.alloc(3200, 2), Buffer.alloc(100, 3)]);
  await play.append("reply", pcm.subarray(0, 3200));
  assert.equal(play.pendingBytes, 640);
  await play.append("reply", pcm.subarray(3200));
  assert.equal(play.pendingBytes, 100);
  await play.end("reply");
  assert.deepEqual(
    frames.map((frame) => frame.length),
    [1280, 1280, 1280, 1280, 1280, 100],
  );
  assert.deepEqual(Buffer.concat(frames), pcm);
  assert.deepEqual(events, [0, 6]);
});

test("moderation flush interrupts a blocked gateway write before queued audio reaches the socket", async () => {
  const blocked = deferred<void>(),
    events: string[] = [],
    sent: number[] = [];
  const play = devicePlayback(
    (type, id) => events.push(type + ":" + id),
    async (frame, signal) => {
      if (frame[0] === 2) {
        blocked.resolve();
        await sleep(900, undefined, { signal });
      }
      sent.push(frame[0]);
    },
    { leadMs: 960, frameSamples: 1280 },
  );
  const one = play.append("a", Buffer.alloc(2560, 1));
  const backpressure = play.append("a", Buffer.alloc(2560, 2));
  const queued = play.append("a", Buffer.alloc(2560, 3));
  await blocked.promise;
  play.stop();
  await Promise.all([one, backpressure, queued]);
  await play.append("b", Buffer.alloc(2560, 4));
  assert.deepEqual(sent, [1, 4]);
  assert.deepEqual(events, ["reply.start:a", "reply.stop:a", "reply.start:b"]);
  play.stop();
});

test("capture budget accepts six seconds of queued audio, replenishes at capture speed and stays bounded", async () => {
  const { deviceCaptureBudget } = await import("./device-capture-budget");
  const budget = deviceCaptureBudget(0);
  assert(budget.consume(192_000, 0));
  assert(budget.consume(8192, 0));
  assert(!budget.consume(2, 0));
  assert(budget.consume(36_000, 1000));
  assert(!budget.consume(2, 1000));
  for (let i = 1; i <= 60; i++) assert(budget.consume(32_000, 1000 + i * 1000));
  assert(budget.consume(200_192, 90_000));
  assert(!budget.consume(2, 90_000));
});

test("compressed queued capture exceeding old 80 KB window reaches the call; excess closes once with counts", async (t) => {
  const { encodeVoiceBlock } = await import("./voice-adpcm");
  const { compressedUplink } = await import("./device-uplink");
  const net = await network();
  t.after(net.stop);
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
    games: false,
    game: undefined,
  };
  const id = randomUUID(),
    sample = encodeVoiceBlock(Buffer.alloc(3840));
  let received = 0;
  const diagnostics: string[] = [];
  t.mock.method(console, "info", (line: string) => diagnostics.push(line));
  net.server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      note: () => {
        throw Error("unexpected note");
      },
      call: (io) => {
        io.event("call.ready");
        return {
          audio: (pcm) => {
            received += pcm.length;
          },
          stop: async () => {},
        };
      },
    }),
  );
  const ws = new WebSocket(net.url),
    events = on(ws, "message");
  const next = async () => JSON.parse((await events.next()).value![0].toString());
  assert.equal((await next()).type, "ready");
  ws.send(JSON.stringify({ type: "call.start", id, uplink: compressedUplink }));
  assert.equal((await next()).type, "call.ready");
  for (let i = 0; i < 50; i++) ws.send(sample); // 192 KB decoded in one TCP burst.
  ws.send(JSON.stringify({ type: "ping" }));
  assert.equal((await next()).type, "pong");
  assert.equal(received, 192000);
  const closed = once(ws, "close");
  for (let i = 0; i < 32; i++) ws.send(sample);
  const [code, reason] = await closed;
  assert.equal(code, 1008);
  assert.equal(reason.toString(), "capture_rate");
  const closures = diagnostics.map((line) => JSON.parse(line)).filter((line) => line.event === "socket_close");
  assert.equal(closures.length, 1);
  const [entry] = closures;
  assert.equal(entry.event, "socket_close");
  assert.equal(entry.reason, "capture_rate");
  assert.equal(entry.actionId, id);
  assert.equal(entry.pcmBytes, received);
  assert.equal(entry.wireBytes, (received / 3840) * sample.length);
  assert.equal(entry.messagePcmBytes, 3840);
  assert.equal(entry.messageBytes, sample.length);
  assert(diagnostics.every((line) => !line.includes(binding.profile)));
  await events.return?.();
});

test("a cold connection can drain all six seconds captured before call.start without a startup burst", async () => {
  const { deviceCaptureBudget, audioWindowBytes } = await import("./device-capture-budget");
  const budget = deviceCaptureBudget(0, true);
  assert(!budget.consume(audioWindowBytes + 8194, 0));
  const cold = deviceCaptureBudget(0, true);
  for (let ms = 40; ms <= 6000; ms += 40) assert(cold.consume(2560, ms));
  for (let ms = 6080; ms <= 12000; ms += 80) assert(cold.consume(2560, ms));
  // 6 s before the gateway ever saw call.start, 12.8 s of additional
  // silence on the wire and a delayed 2.4 s TCP window on reconnection.
  assert(budget.consume(audioWindowBytes, 12800));
  for (let ms = 12840; ms <= 29200; ms += 40) assert(budget.consume(2560, ms));
  for (let ms = 29280; ms <= 60000; ms += 80) assert(budget.consume(2560, ms));
});

test("flow-controlled capture can recover 18 seconds but cannot burst a recording at call startup", async () => {
  const { deviceCaptureBudget, audioWindowBytes } = await import("./device-capture-budget");
  const budget = deviceCaptureBudget(0, true);
  assert(!budget.consume(192_000, 0));
  assert(budget.consume(audioWindowBytes, 0));
  assert(!budget.consume(8194, 0));
  assert(!budget.consume(192_000, 18_000));
  for (let i = 0; i < 450; i++) assert(budget.consume(2560, 18_000 + 40 * i));
  for (let i = 0; i < 600; i++) assert(budget.consume(2560, 36_000 + 80 * i));
  assert(!budget.consume(640_000, 200_000));
});

test("only negotiated calls can abbreviate exact silence and the gateway counts every sample", async (t) => {
  const { decodeDeviceUplink, compressedUplink } = await import("./device-uplink");
  for (const n of [0, 1, 4, 6, 7, 255]) {
    const wire = Buffer.from([n]);
    assert.equal(decodeDeviceUplink(wire, false), undefined);
    assert.equal(decodeDeviceUplink(wire, true, true), undefined);
    assert.deepEqual(
      decodeDeviceUplink(wire, false, true),
      n >= 1 && n <= 6 ? Buffer.alloc(n * 640) : undefined,
    );
  }
  const net = await network();
  t.after(net.stop);
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
    games: false,
    game: undefined,
  };
  const id = randomUUID(),
    audio: Buffer[] = [],
    logs: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(JSON.parse(line)));
  net.server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      note: () => assert.fail(),
      call: (io) => {
        io.event("call.ready");
        return {
          audio: (pcm) => {
            audio.push(pcm);
          },
          stop: async () => {},
        };
      },
    }),
  );
  const ws = new WebSocket(net.url),
    events = on(ws, "message");
  const next = async () => JSON.parse((await events.next()).value![0].toString());
  assert.equal((await next()).mediaFlow, 1);
  const report = {
    type: "link.report",
    id: randomUUID(),
    kind: "call",
    reason: "wifi",
    wifiReason: 200,
    minRssi: -80,
    maxLoopMs: 23,
    micRestarts: 1,
    micFailed: 2,
    writeErrno: "hidden",
    ssid: "hidden",
    backlogMs: -1,
  };
  for (const value of [{ ...report, reason: "hidden" }, report, report]) ws.send(JSON.stringify(value));
  ws.send(
    JSON.stringify({
      type: "call.start",
      id,
      mediaFlow: 1,
      uplink: compressedUplink,
      downlink: compressedUplink,
    }),
  );
  assert.equal((await next()).mediaFlow, 1);
  for (let i = 0; i < 8; i++) ws.send(Buffer.from([4]));
  assert.deepEqual(await next(), { type: "call.ack", id, samples: 10240 });
  assert.deepEqual(Buffer.concat(audio), Buffer.alloc(20480));
  assert.deepEqual(
    logs.filter((l) => l.event === "board_link_loss"),
    [
      {
        source: "device_gateway",
        event: "board_link_loss",
        actionId: report.id,
        kind: "call",
        reason: "wifi",
        wifiReason: 200,
        minRssi: -80,
        maxLoopMs: 23,
        micRestarts: 1,
      },
    ],
  );
  assert(!JSON.stringify(logs).includes("hidden"));
  const closed = once(ws, "close");
  ws.send(JSON.stringify({ type: "playback.ack", id, samples: 1 }));
  const [code, reason] = await closed;
  assert.equal(code, 1008);
  assert.equal(reason.toString(), "invalid_playback_ack");
  await events.return?.();
});

test(
  "a v3 call hands off the first 20 ms after each reply and keeps the microphone available while working",
  { timeout: 5000 },
  async (t) => {
    const { compressedUplink } = await import("./device-uplink");
    const { encodeVoiceBlock, decodeVoiceBlock } = await import("./voice-adpcm");
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const id = randomUUID(),
      audio: Buffer[] = [],
      logs: Record<string, unknown>[] = [];
    const provider = deferred<LiveCallbacks>(),
      lookup = deferred<string>(),
      result = deferred<string>();
    t.mock.method(console, "info", (line: string) => logs.push(JSON.parse(line)));
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => binding,
        note: () => assert.fail(),
        call: (io) =>
          deviceCall(io, {
            startDeviceCall: async () => {},
            endDeviceCall: async () => {},
            deviceContext: async () => "{}",
            sammyPersonality: async () => "Sammy",
            reviewStreamingReply: async () => "allowed",
            delegateDeviceCall: () => lookup.promise,
            saveDeviceSpeech: async () => {},
            openAISpeech: async () => null,
            connectLive: (_start, cb) => {
              provider.resolve(cb);
              return {
                audio: (pcm) => audio.push(pcm),
                close: async () => {},
                context: () => {},
                result: (_id, text) => result.resolve(text),
              };
            },
          }),
      }),
    );
    const ws = new WebSocket(net.url),
      events = on(ws, "message");
    const next = async () => {
      const [frame, binary] = (await events.next()).value!;
      return binary ? decodeVoiceBlock(frame) : JSON.parse(frame.toString());
    };
    assert.equal((await next()).mediaFlow, 1);
    ws.send(
      JSON.stringify({
        type: "call.start",
        id,
        mediaFlow: 1,
        workState: true,
        earlyGreeting: true,
        uplink: compressedUplink,
        downlink: compressedUplink,
        livePlayout: 3,
        downlinkFrameSamples: 1280,
      }),
    );
    const live = await provider.promise;
    assert.equal((await next()).type, "call.greeting");
    live.ready();
    assert.equal((await next()).livePlayout, 3);
    live.transcript("user", "Find the local forecast.", 0, 800);
    live.delegate("weather", 810);
    assert.deepEqual(await next(), { type: "call.working", id, active: true });
    for (const turn of [1, 2]) {
      live.audio(Buffer.alloc(1280, turn));
      live.audio(Buffer.alloc(15360));
      assert.equal((await next()).type, "reply.start");
      let length = 0,
        finished = false;
      for (;;) {
        const frame = await next();
        if (frame.type === "reply.end") break;
        if (frame.type === "call.working") {
          assert.equal(turn, 2);
          assert.deepEqual(frame, { type: "call.working", id, active: false });
          finished = true;
        } else {
          assert.equal(frame.length, 1280);
          length += frame.length;
        }
      }
      assert.equal(length, 1280 + 15360);
      assert.equal(finished, turn === 2);
      ws.send(Buffer.from([4])); // speaker guard advances Live's clock
      const onset = encodeVoiceBlock(Buffer.alloc(640, turn + 3));
      ws.send(onset);
      ws.send(JSON.stringify({ type: "ping" }));
      assert.equal((await next()).type, "pong");
      assert.deepEqual(audio.at(-2), Buffer.alloc(2560));
      assert.deepEqual(audio.at(-1), decodeVoiceBlock(onset));
      if (turn === 1) {
        lookup.resolve("Which town?");
        assert.equal(await result.promise, "Which town?");
      }
    }
    assert.equal(audio.length, 4);
    assert.deepEqual(
      logs.filter((l) => l.event === "first_input_packet").map((l) => [l.inputMs, l.packetMs]),
      [
        [100, 20],
        [200, 20],
      ],
    );
    assert.deepEqual(
      logs.filter((l) => l.event === "provider_quiet").map((l) => l.quietMs),
      [480, 480],
    );
    assert.doesNotMatch(JSON.stringify(logs), /local forecast|Which town/);
    ws.send(JSON.stringify({ type: "call.end", id, reason: "button" }));
    assert.equal((await next()).type, "reply.stop");
    assert.equal((await next()).type, "call.ended");
    const closed = once(ws, "close");
    ws.close();
    await closed;
    await events.return?.();
  },
);

for (const board of ["receipt", "disconnected", "legacy"]) {
  test("spoken hang-up over a live handheld socket with " + board + " board", { timeout: 5000 }, async (t) => {
    const { compressedUplink } = await import("./device-uplink");
    const { decodeVoiceBlock } = await import("./voice-adpcm");
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const id = randomUUID(),
      provider = deferred<LiveCallbacks>(),
      ended = deferred<string>();
    const audio: Buffer[] = [];
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => binding,
        note: () => assert.fail(),
        call: (io) =>
          deviceCall(io, {
            startDeviceCall: async () => {},
            endDeviceCall: async (_hash, _id, reason) => ended.resolve(reason),
            understandTurn: async () => ({ plan: { kind: "end" } }),
            deviceContext: async () => "{}",
            sammyPersonality: async () => "Sammy",
            reviewStreamingReply: async () => "allowed",
            delegateDeviceCall: async () => assert.fail(),
            saveDeviceSpeech: async () => {},
            openAISpeech: async () => assert.fail(),
            connectLive: (_start, cb) => {
              provider.resolve(cb);
              return { audio: () => {}, close: async () => {}, context: () => {}, result: () => assert.fail() };
            },
          }),
      }),
    );
    const ws = new WebSocket(net.url),
      events = on(ws, "message");
    const next = async () => {
      for (;;) {
        const [frame, binary] = (await events.next()).value!;
        if (!binary) {
          const event = JSON.parse(frame.toString());
          if (event.type === "call.working") continue;
          return event;
        }
        audio.push(decodeVoiceBlock(frame)!);
      }
    };
    assert.equal((await next()).mediaFlow, 1);
    ws.send(
      JSON.stringify({
        type: "call.start",
        id,
        mediaFlow: 1,
        workState: true,
        endAfterPlayback: board !== "legacy",
        uplink: compressedUplink,
        downlink: compressedUplink,
        livePlayout: 3,
        downlinkFrameSamples: 1280,
      }),
    );
    const live = await provider.promise;
    live.ready();
    assert.equal((await next()).type, "call.ready");
    live.transcript("user", "Okay, bye.", 0, 510);
    live.audio(Buffer.alloc(3200, 3));
    assert.equal((await next()).type, "reply.start");
    // The real stream finishes its farewell before the reversible hold
    // commits to closing the line.
    live.audio(Buffer.alloc(320, 2));
    live.audio(Buffer.alloc(15360));
    assert.equal((await next()).type, "reply.end");
    assert.equal(Buffer.concat(audio).length, 3200 + 320 + 15360);
    assert.deepEqual(await next(), { type: "call.closing", id, reason: "farewell" });
    if (board === "disconnected") {
      ws.terminate();
    } else {
      if (board === "receipt") {
        assert.deepEqual(await next(), { type: "call.hangup", id, afterPlayback: true });
        ws.send(JSON.stringify({ type: "ping" }));
        assert.equal((await next()).type, "pong"); // The socket still awaits the DAC.
        for (let n = 0; n < 2; n++) ws.send(JSON.stringify({ type: "call.end", id, reason: "farewell" }));
      }
      assert.deepEqual(await next(), { type: "call.ended", id, reason: "ended" });
      if (board === "legacy") ws.send(Buffer.from([4]));
      ws.send(JSON.stringify({ type: "ping" }));
      assert.equal((await next()).type, "pong");
      ws.close();
    }
    assert.equal(await ended.promise, "ended");
    await events.return?.();
  });
}

test(
  "a missing speaker ACK holds playout, an ACK resumes it and a withdrawal stops the pending frames",
  { timeout: 8000 },
  async (t) => {
    const { compressedUplink } = await import("./device-uplink");
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const id = randomUUID(),
      frames: Buffer[] = [],
      messages: string[] = [];
    const ioReady = deferred<import("./device-note").DeviceActionIO>();
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => binding,
        note: () => assert.fail(),
        call: (io) => {
          io.event("call.ready");
          ioReady.resolve(io);
          return { audio: () => {}, stop: async () => io.playback.stop() };
        },
      }),
    );
    const ws = new WebSocket(net.url);
    ws.on("message", (data, binary) =>
      binary ? frames.push(data as Buffer) : messages.push(JSON.parse(data.toString()).type),
    );
    await once(ws, "message");
    ws.send(
      JSON.stringify({
        type: "call.start",
        id,
        mediaFlow: 1,
        uplink: compressedUplink,
        downlink: compressedUplink,
        livePlayout: 3,
      }),
    );
    const io = await ioReady.promise;
    const pending = io.playback.append("reply", Buffer.alloc(32 * 4800, 7));
    while (frames.length < 60) await sleep(10);
    await sleep(120);
    assert.equal(frames.length, 60);
    ws.send(JSON.stringify({ type: "playback.ack", id, samples: 640 * 16 }));
    while (frames.length < 76) await sleep(10);
    await sleep(80);
    assert.equal(frames.length, 76);
    io.playback.stop();
    await pending;
    ws.send(JSON.stringify({ type: "ping" }));
    while (messages.at(-1) !== "pong") await sleep(10);
    assert.equal(frames.length, 76);
    assert.deepEqual(messages, ["ready", "call.ready", "reply.start", "reply.stop", "pong"]);
    ws.close();
  },
);

test(
  "a verified transport swap resumes the same live call only at its exact output cursor",
  { timeout: 5000 },
  async (t) => {
    const { compressedUplink } = await import("./device-uplink");
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const id = randomUUID(),
      hash = Buffer.alloc(32, 2),
      ends: (string | undefined)[] = [];
    let count = 0,
      bytes = 0;
    const first = deferred<ReturnType<typeof attachDevice>>();
    const ioReady = deferred<import("./device-note").DeviceActionIO>();
    net.server.once("connection", (ws) =>
      first.resolve(
        attachDevice(ws, hash, binding, {
          validate: async () => binding,
          note: () => assert.fail(),
          call: (io) => {
            count++;
            io.event("call.ready");
            ioReady.resolve(io);
            return {
              audio: (pcm) => {
                bytes += pcm.length;
              },
              stop: async (reason) => {
                ends.push(reason);
              },
            };
          },
        }),
      ),
    );
    const initial = new WebSocket(net.url);
    const next = async (ws: WebSocket) => JSON.parse((await once(ws, "message"))[0].toString());
    assert.equal((await next(initial)).type, "ready");
    initial.send(
      JSON.stringify({
        type: "call.start",
        id,
        mediaFlow: 1,
        workState: true,
        uplink: compressedUplink,
        downlink: compressedUplink,
      }),
    );
    assert.equal((await next(initial)).type, "call.ready");
    initial.send(Buffer.from([4]));
    initial.send(JSON.stringify({ type: "ping" }));
    assert.equal((await next(initial)).type, "pong");
    const io = await ioReady.promise,
      takeover = await first.promise;
    io.event("call.working", { active: true });
    assert.deepEqual(await next(initial), { type: "call.working", id, active: true });
    io.event("device.schedule.refresh");
    assert.equal((await next(initial)).type, "device.schedule.refresh");
    const link = once(net.server, "connection");
    const replacement = new WebSocket(net.url);
    const [serverLink] = await link;
    const resume = { id, cursor: 2 };
    assert(!takeover(serverLink, hash, binding, { id, cursor: 1 }));
    assert(!takeover(serverLink, hash, binding, { ...resume, id: randomUUID() }));
    assert(!takeover(serverLink, Buffer.alloc(32), binding, resume));
    for (const denied of [
      { profile: randomUUID() },
      { binding: randomUUID() },
      { conversationId: randomUUID() },
      { quiet: true },
    ])
      assert(!takeover(serverLink, hash, { ...binding, ...denied }, resume));
    const replaced = once(initial, "close");
    assert(takeover(serverLink, hash, binding, resume));
    assert.deepEqual(await next(replacement), {
      type: "ready",
      mediaFlow: 1,
      noteCodec: compressedUplink,
      resumed: id,
      samples: 1280,
    });
    await replaced;
    assert(!takeover(serverLink, hash, binding, resume));
    assert.deepEqual(ends, []);
    for (let i = 0; i < 8; i++) replacement.send(Buffer.from([4]));
    assert.deepEqual(await next(replacement), { type: "call.ack", id, samples: 9 * 1280 });
    assert.equal(bytes, 9 * 2560);
    assert.equal(count, 1);
    replacement.send(JSON.stringify({ type: "call.end", id, reason: "button" }));
    assert.equal((await next(replacement)).type, "call.ended");
    assert.deepEqual(ends, ["ended"]);
    assert(!takeover(serverLink, hash, binding, resume));
    replacement.close();
  },
);

test(
  "a negotiated note preserves pre-roll and a final 20 ms block, commits once and returns compressed speech",
  { timeout: 5000 },
  async (t) => {
    const { compressedUplink } = await import("./device-uplink");
    const { encodeVoiceBlock, decodeVoiceBlock } = await import("./voice-adpcm");
    const net = await network();
    t.after(net.stop);
    const binding = {
      profile: randomUUID(),
      binding: randomUUID(),
      conversationId: randomUUID(),
      deviceContextRevision: 0,
      streamNotes: false,
      noteStreamRevision: 0,
      quiet: false,
      mode: "managed" as const,
      voice: "balanced" as const,
      speed: 100,
      avatar: "reef-blue" as const,
      games: false,
      game: undefined,
    };
    const id = randomUUID(),
      logs: Record<string, unknown>[] = [];
    const validate = deferred<void>(),
      sent = deferred<void>();
    let submits = 0;
    const frames: Buffer[] = [];
    const audio = Buffer.alloc(1282, 12);
    t.mock.method(console, "info", (line: string) => logs.push(JSON.parse(line)));
    net.server.on("connection", (ws) =>
      attachDevice(ws, Buffer.alloc(32), binding, {
        validate: async () => {
          await validate.promise;
          return binding;
        },
        call: () => assert.fail(),
        note: (io) => ({
          audio: (pcm) => frames.push(pcm),
          get submitted() {
            return submits > 0;
          },
          stop: () => undefined,
          send: () => {
            submits++;
            io.event("note.accepted");
            void io.playback
              .append(id, audio)
              .then(() => io.playback.end(id))
              .then(() => {
                io.event("note.done");
                io.finish();
                sent.resolve();
              });
          },
        }),
      }),
    );
    const ws = new WebSocket(net.url),
      events = on(ws, "message");
    const next = async () => JSON.parse((await events.next()).value![0].toString());
    assert.equal((await next()).noteCodec, compressedUplink);
    ws.send(
      JSON.stringify({
        type: "note.start",
        id,
        uplink: compressedUplink,
        downlink: compressedUplink,
        mediaFlow: 1,
      }),
    );
    const packet = encodeVoiceBlock(Buffer.alloc(3840, 4)),
      tail = encodeVoiceBlock(Buffer.alloc(640, 7));
    for (let i = 0; i < 16; i++) ws.send(packet);
    ws.send(tail);
    const send = {
      type: "note.send",
      id,
      samples: 31040,
      releaseToSendMs: 53,
      minRssi: -67,
      ssid: "sensitive",
      blocked: -5,
      micRestarts: 1,
    };
    ws.send(JSON.stringify(send));
    ws.send(JSON.stringify(send));
    assert.deepEqual(await next(), { type: "note.ack", id, samples: 30720 });
    assert.equal(submits, 0);
    assert.equal(frames.length, 0);
    validate.resolve();
    assert.equal((await next()).type, "note.accepted");
    assert.equal((await next()).type, "reply.start");
    const played: Buffer[] = [];
    for (let i = 0; i < 2; i++) {
      const [block, binary] = (await events.next()).value!;
      assert(binary);
      played.push(decodeVoiceBlock(block)!);
    }
    assert.deepEqual(Buffer.concat(played), audio);
    assert.equal((await next()).type, "reply.end");
    assert.equal((await next()).type, "note.done");
    await sent.promise;
    const timing = {
      type: "note.timing",
      id,
      releaseToAcceptedMs: 893,
      releaseToFirstFrameMs: 2020,
      releaseToDacMs: 2359,
      muted: 0,
      ssid: "sensitive",
    };
    for (const message of [
      { ...timing, id: randomUUID() },
      { ...timing, releaseToDacMs: 2019 },
      { ...timing, muted: true },
      timing,
      { ...timing, muted: 1 },
      { type: "ping" },
    ])
      ws.send(JSON.stringify(message));
    assert.equal((await next()).type, "pong");
    assert.deepEqual(
      logs.filter((e) => e.stage === "board_playback"),
      [
        {
          source: "device_note",
          stage: "board_playback",
          noteId: id,
          releaseToAcceptedMs: 893,
          releaseToFirstFrameMs: 2020,
          releaseToDacMs: 2359,
          muted: 0,
        },
      ],
    );
    assert.equal(submits, 1);
    assert.equal(Buffer.concat(frames).length, 62080);
    assert.deepEqual(frames.at(-1), Buffer.alloc(640, 7));
    assert.equal(logs.find((e) => e.stage === "upload")?.wireBytes, 16 * 964 + 164);
    assert.equal(logs.find((e) => e.stage === "upload")?.releaseToSendMs, 53);
    assert.equal(logs.find((e) => e.stage === "upload")?.micRestarts, 1);
    assert(!JSON.stringify(logs).includes("sensitive"));
    await events.return?.();
    ws.terminate();
  },
);

test("a truncated, cancelled or malformed note never commits a transcription", { timeout: 5000 }, async (t) => {
  const { compressedUplink } = await import("./device-uplink");
  const { encodeVoiceBlock } = await import("./voice-adpcm");
  const net = await network();
  t.after(net.stop);
  const binding = {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
    games: false,
    game: undefined,
  };
  let sends = 0,
    stops = 0;
  net.server.on("connection", (ws) =>
    attachDevice(ws, Buffer.alloc(32), binding, {
      validate: async () => binding,
      call: () => assert.fail(),
      note: () => ({
        audio: () => {},
        send: () => {
          sends++;
        },
        get submitted() {
          return false;
        },
        stop: () => {
          stops++;
          return undefined;
        },
      }),
    }),
  );
  const ws = new WebSocket(net.url),
    events = on(ws, "message");
  const next = async () => JSON.parse((await events.next()).value![0].toString());
  await next();
  const start = (id: string) =>
    ws.send(
      JSON.stringify({
        type: "note.start",
        id,
        uplink: compressedUplink,
        downlink: compressedUplink,
        mediaFlow: 1,
      }),
    );
  for (const cancel of [false, true]) {
    const id = randomUUID();
    start(id);
    ws.send(JSON.stringify({ type: "ping" }));
    assert.equal((await next()).type, "pong");
    ws.send(encodeVoiceBlock(Buffer.alloc(3200, 9)));
    if (cancel) ws.send(JSON.stringify({ type: "cancel", id }));
    ws.send(JSON.stringify({ type: "note.send", id, samples: 1920 }));
    if (!cancel) assert.equal((await next()).reason, "incomplete_note");
    ws.send(JSON.stringify({ type: "ping" }));
    assert.equal((await next()).type, "pong");
  }
  assert.equal(stops, 2);
  start(randomUUID());
  const closed = once(ws, "close");
  ws.send(Buffer.from([4])); // A call's compact silence packet is never valid note input.
  const [code, reason] = await closed;
  assert.equal(code, 1008);
  assert.equal(reason.toString(), "invalid_uplink");
  assert.equal(sends, 0);
  await events.return?.();
});

function accessBinding() {
  return {
    profile: randomUUID(),
    binding: randomUUID(),
    conversationId: randomUUID(),
    deviceContextRevision: 0,
    streamNotes: false,
    noteStreamRevision: 0,
    quiet: false,
    mode: "managed" as const,
    voice: "balanced" as const,
    speed: 100,
    avatar: "reef-blue" as const,
  };
}

test(
  "a permission reduction stops Live even while a quiet-hours answer is draining",
  { timeout: 3000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const net = await network();
    t.after(net.stop);
    const binding = accessBinding();
    const stopped = deferred<string>();
    let checks = 0;
    net.server.on("connection", (socket) =>
      attachDevice(socket, Buffer.alloc(32), binding, {
        validate: async () => {
          checks++;
          return { ...binding, quiet: checks > 1, deviceContextRevision: checks > 2 ? 1 : 0 };
        },
        note: () => assert.fail(),
        call: (io) => {
          io.event("call.ready");
          return { audio: () => {}, stop: async (reason) => stopped.resolve(reason!) };
        },
      }),
    );
    const board = new WebSocket(net.url),
      events = on(board, "message");
    const next = async () => JSON.parse((await events.next()).value![0].toString());
    const id = randomUUID();
    assert.equal((await next()).type, "ready");
    board.send(JSON.stringify({ type: "call.start", id }));
    assert.equal((await next()).type, "call.ready");
    t.mock.timers.tick(5_000);
    assert.deepEqual(await next(), { type: "call.closing", id, reason: "quiet_hours" });
    t.mock.timers.tick(5_000);
    assert.equal(await stopped.promise, "context_changed");
    assert.deepEqual(await next(), { type: "error", id, reason: "context_changed" });
    assert.deepEqual(await next(), { type: "call.ended", id, reason: "context_changed" });
    await events.return?.();
    board.terminate();
  },
);

test("a stalled binding check cannot keep an admitted microphone open", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const net = await network();
  t.after(net.stop);
  const binding = accessBinding(),
    query = deferred<typeof binding>(),
    started = deferred<void>();
  const stopped = deferred<string>(),
    active = deferred<import("./device-note").DeviceActionIO>();
  let checks = 0;
  net.server.on("connection", (socket) =>
    attachDevice(socket, Buffer.alloc(32), binding, {
      validate: async () => {
        if (!checks++) return binding;
        started.resolve();
        return query.promise;
      },
      note: () => assert.fail(),
      call: (io) => {
        active.resolve(io);
        io.event("call.ready");
        return { audio: () => {}, stop: async (reason) => stopped.resolve(reason!) };
      },
    }),
  );
  const board = new WebSocket(net.url);
  const next = async () => JSON.parse((await once(board, "message"))[0].toString());
  assert.equal((await next()).type, "ready");
  board.send(JSON.stringify({ type: "call.start", id: randomUUID() }));
  assert.equal((await next()).type, "call.ready");
  const confirmation = (await active.promise).confirmAccess!();
  await started.promise;
  t.mock.timers.tick(12_001);
  assert.equal(await stopped.promise, "device_unavailable");
  query.resolve(binding);
  assert.equal(await confirmation, false);
  board.terminate();
});

test("a resumed transport cannot inherit a call after an off/on toggle", { timeout: 3000 }, async (t) => {
  const { compressedUplink } = await import("./device-uplink");
  const net = await network();
  t.after(net.stop);
  const binding = accessBinding(),
    token = Buffer.alloc(32, 7),
    id = randomUUID();
  const stopped = deferred<string>(),
    attached = deferred<ReturnType<typeof attachDevice>>();
  net.server.once("connection", (socket) =>
    attached.resolve(
      attachDevice(socket, token, binding, {
        validate: async () => binding,
        note: () => assert.fail(),
        call: (io) => {
          io.event("call.ready");
          return { audio: () => {}, stop: async (reason) => stopped.resolve(reason!) };
        },
      }),
    ),
  );
  const board = new WebSocket(net.url);
  const next = async () => JSON.parse((await once(board, "message"))[0].toString());
  assert.equal((await next()).type, "ready");
  board.send(
    JSON.stringify({
      type: "call.start",
      id,
      mediaFlow: 1,
      uplink: compressedUplink,
      downlink: compressedUplink,
    }),
  );
  assert.equal((await next()).type, "call.ready");
  const connection = once(net.server, "connection");
  const replacement = new WebSocket(net.url);
  const [[socket]] = await Promise.all([connection, once(replacement, "open")]);
  assert.equal(
    (await attached.promise)(socket, token, { ...binding, deviceContextRevision: 1 }, { id, cursor: 0 }),
    false,
  );
  assert.equal(await stopped.promise, "context_changed");
  replacement.terminate();
  board.terminate();
});

test(
  "a note released after access changed cannot start transcription or submit",
  { timeout: 3000 },
  async (t) => {
    const { deviceNote } = await import("./device-note");
    const net = await network();
    t.after(net.stop);
    const binding = accessBinding(),
      cancelled = deferred<void>();
    let checks = 0;
    net.server.on("connection", (socket) =>
      attachDevice(socket, Buffer.alloc(32), binding, {
        validate: async () => ({ ...binding, deviceContextRevision: checks++ }),
        call: () => assert.fail(),
        note: (io) =>
          deviceNote(io, {
            reserveDeviceNote: async () => 201,
            cancelVoice: async () => {
              cancelled.resolve();
              return { status: 204 };
            },
            transcribeRecording: async () => assert.fail("A revoked note reached transcription"),
            submitDeviceNote: async () => assert.fail("A revoked note submitted"),
            renderNoteSpeech: async () => assert.fail("A revoked note played"),
          }),
      }),
    );
    const board = new WebSocket(net.url);
    const next = async () => JSON.parse((await once(board, "message"))[0].toString());
    assert.equal((await next()).type, "ready");
    const id = randomUUID();
    board.send(JSON.stringify({ type: "note.start", id }));
    for (let i = 0; i < 4; i++) board.send(Buffer.alloc(8_000, 4));
    board.send(JSON.stringify({ type: "note.send", id }));
    assert.deepEqual(await next(), { type: "error", id, reason: "context_changed" });
    await cancelled.promise;
    assert.equal(checks, 2);
    board.terminate();
  },
);

for (const resubscribed of [true, false])
  test(
    "withdrawing note streaming stops this capture's external stream, re-enabled " + resubscribed,
    { timeout: 3000 },
    async (t) => {
      const net = await network();
      t.after(net.stop);
      const binding = { ...accessBinding(), streamNotes: true };
      const active = deferred<import("./device-note").DeviceActionIO>();
      let changed = false,
        stopped = false;
      net.server.on("connection", (socket) =>
        attachDevice(socket, Buffer.alloc(32), binding, {
          validate: async () =>
            changed ? { ...binding, streamNotes: resubscribed, noteStreamRevision: 1 } : binding,
          call: () => assert.fail(),
          note: (io) => {
            active.resolve(io);
            return {
              audio: () => {},
              send: () => {},
              stop: () => {
                stopped = true;
                return undefined;
              },
              submitted: false,
            };
          },
        }),
      );
      const board = new WebSocket(net.url);
      await once(board, "message");
      board.send(JSON.stringify({ type: "note.start", id: randomUUID() }));
      const io = await active.promise;
      assert.equal(io.noteStream?.aborted, false);
      changed = true;
      assert.equal(await io.confirmAccess!(), true);
      assert.equal(io.noteStream?.aborted, true);
      assert.equal(stopped, false);
      io.finish("cancelled");
      board.terminate();
    },
  );

test("enabling permission during capture cannot stream earlier audio", { timeout: 3000 }, async (t) => {
  const net = await network();
  t.after(net.stop);
  const binding = accessBinding();
  const first = deferred<import("./device-note").DeviceActionIO>();
  const second = deferred<import("./device-note").DeviceActionIO>();
  let enabled = false;
  net.server.on("connection", (socket) =>
    attachDevice(socket, Buffer.alloc(32), binding, {
      validate: async () => ({ ...binding, streamNotes: enabled }),
      call: () => assert.fail(),
      note: (io) => {
        (enabled ? second : first).resolve(io);
        return { audio: () => {}, send: () => {}, stop: () => undefined, submitted: false };
      },
    }),
  );
  const board = new WebSocket(net.url);
  await once(board, "message");
  board.send(JSON.stringify({ type: "note.start", id: randomUUID() }));
  const current = await first.promise;
  assert.equal(current.noteStream, undefined);
  enabled = true;
  assert.equal(await current.confirmAccess!(), true);
  assert.equal(current.noteStream, undefined);
  current.finish("cancelled");
  board.send(JSON.stringify({ type: "note.start", id: randomUUID() }));
  const fresh = await second.promise;
  assert.equal(fresh.noteStream?.aborted, false);
  fresh.finish("cancelled");
  board.terminate();
});
