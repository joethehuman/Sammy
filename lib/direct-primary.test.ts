import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PoolClient } from "pg";
import { db } from "./db";
import { modelOptionAvailable } from "./managed-config";
import { modelJobs } from "./household-models";
import { managedPrimaryDecision } from "./managed-primary";
import { generationIdleMs, streamInference } from "./family-inference";
import type { PrimaryRequest } from "./managed-primary-context";

const profileId = "synthetic-primary-profile";
const scope = { id: "synthetic-primary-turn", profileId, sessionId: `direct:${profileId}` };

function request(): PrimaryRequest {
  return {
    conversation: {
      isMain: true,
      question: "What do otters eat?",
      voice: false,
      localDate: "2026-11-26",
      privateGoogle: false,
      projects: [],
      currentProject: null,
      savedArtwork: [],
      failedTurns: [],
      facts: [],
      history: [
        {
          replyId: "previous",
          question: "Hello",
          answer: "Hi there!",
          toolOutcomes: [],
          forecast: undefined,
          sources: [],
        },
      ],
      permissions: { web: false, images: false, projects: false },
      locationSettings: { currentLocationEnabled: false, homeCitySaved: false },
      capabilities: {
        workspace: false,
        project: false,
        projectInternet: false,
        deviceAlerts: false,
        search: false,
        read: false,
        webImages: false,
        images: false,
        memory: false,
        notes: true,
        location: false,
        weather: false,
        pdf: false,
      },
      chatTools: { note: "Save a note." },
    },
    finishResearch: false,
    research: [],
  } as unknown as PrimaryRequest;
}

function stream(content: string, finish = "stop") {
  const parts = [content.slice(0, 9), content.slice(9, 20), content.slice(20)].filter(Boolean);
  const events = [
    ...parts.map((text) => ({ choices: [{ delta: { content: text } }] })),
    { choices: [{ delta: {}, finish_reason: finish }] },
    {
      id: "chatcmpl-fixture",
      model: "fixture-model",
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Call = { url: string; headers: Record<string, string>; body: Record<string, any>; at: number };

function setup(t: TestContext, model: string, responses: Array<() => Response>) {
  const keys = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DO_INFERENCE_API_KEY: process.env.DO_INFERENCE_API_KEY,
  };
  process.env.OPENAI_API_KEY = "fixture-openai-key";
  process.env.DO_INFERENCE_API_KEY = "fixture-do-key";
  t.after(() => {
    for (const [key, value] of Object.entries(keys))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  t.mock.method(console, "info", () => {});
  const client = {
    async query(sql: string) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.startsWith("SELECT set_config")) return { rows: [{ restricted: true }] };
      if (sql.includes("model_settings")) return { rows: [{ models: { sammy: model } }] };
      if (sql.includes("INSERT INTO profile_usage_events")) return { rows: [], rowCount: 1 };
      throw new Error("Unexpected database statement in test: " + sql);
    },
    release() {},
  } as unknown as PoolClient;
  t.mock.method(db, "connect", async () => client);
  const calls: Call[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
      at: performance.now(),
    });
    const next = responses.shift();
    if (!next) throw new Error("Unexpected extra inference request");
    return next();
  });
  return calls;
}

function decide(prepared: string[] = [], budget = 120_000) {
  return managedPrimaryDecision(scope, 0, "STATIC PERSONA", request(), new AbortController().signal, {
    deadline: Date.now() + budget,
    prepareReply: (text) => prepared.push(text),
  });
}

for (const mode of ["fast", "rejected", "off", "direct", "note", "web", "other"]) {
  test(
    "optional Fast keeps the household provider and applies only to live Sol actions – " + mode,
    async (t) => {
      const setting = process.env.SAMMY_LIVE_SOL_FAST;
      process.env.SAMMY_LIVE_SOL_FAST = mode === "off" ? "0" : "1";
      t.after(() => {
        if (setting === undefined) delete process.env.SAMMY_LIVE_SOL_FAST;
        else process.env.SAMMY_LIVE_SOL_FAST = setting;
      });
      const model =
        mode === "other"
          ? "openai-gpt-6.1-terra"
          : mode === "direct"
            ? "direct:gpt-6.2-sol"
            : "openai-gpt-6.2-sol";
      const decision = { kind: "note", title: "Saturday", text: "Laundry" };
      const text = JSON.stringify(decision);
      const response = () =>
        new Response(
          [
            { type: "response.output_text.delta", delta: text },
            {
              type: "response.completed",
              response: {
                status: "completed",
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text }],
                  },
                ],
              },
            },
          ]
            .map((event) => "data: " + JSON.stringify(event) + "\n\n")
            .join(""),
        );
      const calls = setup(
        t,
        model,
        mode === "fast"
          ? [response]
          : [...(mode === "rejected" ? [() => new Response(null, { status: 400 })] : []), () => stream(text)],
      );
      const input = request();
      input.conversation.voice = mode !== "web";
      input.handheldInteraction = mode === "web" ? undefined : mode === "note" ? "device-note" : "device-call";
      const answer = await managedPrimaryDecision(
        scope,
        0,
        "STATIC PERSONA",
        input,
        new AbortController().signal,
        { deadline: Date.now() + 8000, prepareReply: () => assert.fail("Action leaked") },
      );
      assert.deepEqual(answer, decision);
      assert.equal(calls.length, mode === "rejected" ? 2 : 1);
      const fast = mode === "fast" || mode === "rejected";
      const { body, url } = calls[0];
      assert.ok(url.includes(mode === "direct" ? "api.openai.com/" : "inference.do-ai.run/"));
      assert.ok(url.endsWith(fast ? "/responses" : "/chat/completions"));
      assert.equal(body.service_tier, fast ? "fast" : undefined);
      assert.ok(!("liveAction" in body));
      if (fast) {
        assert.equal(body.store, false);
        assert.equal(body.model, model);
        assert.equal(body.reasoning.effort, "medium");
        assert.equal(body.max_output_tokens, 8000);
        assert.equal(body.text.format.type, "json_object");
      }
      if (mode === "rejected") {
        assert.equal(calls[1].body.service_tier, undefined);
        assert.equal(calls[1].body.model, model);
        assert.deepEqual(calls[1].body.messages, body.input);
      }
    },
  );
}

function slowStream(t: TestContext, repair?: () => Response) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let writer!: ReadableStreamDefaultController<Uint8Array>,
    cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller;
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  const calls = setup(t, "openai-gpt-6.1-terra", [() => response, ...(repair ? [repair] : [])]);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const send = async (content: string, done = false) => {
    const choice = { delta: { content }, finish_reason: done ? "stop" : null };
    writer.enqueue(
      Buffer.from(`data: ${JSON.stringify({ choices: [choice] })}\n\n${done ? "data: [DONE]\n\n" : ""}`),
    );
    await flush();
  };
  return {
    calls,
    send,
    flush,
    get cancelled() {
      return cancelled;
    },
  };
}

test("a healthy reply can stream past both former cutoffs and finish without waiting for socket close", async (t) => {
  const s = slowStream(t);
  const result = decide();
  await s.flush();
  for (const part of ['{"kind":"say","text":"', "Drifting ", "slowly."]) {
    t.mock.timers.tick(25_000);
    await s.send(part);
  }
  await s.send('"}', true);
  assert.deepEqual(await result, { kind: "say", text: "Drifting slowly." });
  assert.equal(s.cancelled, true);
  assert.equal(s.calls.length, 1);
});

test("even continuous output stops exactly at the two-minute turn deadline", async (t) => {
  const s = slowStream(t);
  const result = decide();
  await s.flush();
  for (const part of ['{"kind":"say","text":"', "One ", "two ", "three "]) {
    t.mock.timers.tick(25_000);
    await s.send(part);
  }
  t.mock.timers.tick(19_999);
  await s.send("four");
  assert.equal(s.cancelled, false);
  const failed = assert.rejects(result, { name: "TurnDeadline" });
  t.mock.timers.tick(1);
  await failed;
  assert.equal(s.cancelled, true);
  assert.equal(s.calls.length, 1);
});

test("a repair inherits the original turn deadline even though it starts a fresh request", async (t) => {
  const s = slowStream(t, () => new Response(new ReadableStream()));
  const result = decide([], 35_000);
  await s.flush();
  t.mock.timers.tick(25_000);
  await s.send('{"kind":"note","title":', true);
  assert.equal(s.calls.length, 2);
  const failed = assert.rejects(result, { name: "TurnDeadline" });
  t.mock.timers.tick(10_000);
  await failed;
});

for (const mode of ["start", "stall", "deadline", "cancel"]) {
  test("generation closes the reader without a retry on " + mode, async (t) => {
    const s = slowStream(t);
    const controller = new AbortController();
    const result = streamInference(
      { model: "openai-gpt-6.1-terra", messages: [], max_completion_tokens: 10 },
      () => {},
      Date.now() + (mode === "deadline" ? 35_000 : 120_000),
      undefined,
      controller.signal,
    );
    await s.flush();
    if (mode !== "start") await s.send("Opening");
    t.mock.timers.tick(25_000);
    await s.send(mode === "deadline" ? " words" : "   ");
    await s.send("");
    const failed = assert.rejects(result, {
      name:
        mode === "cancel"
          ? "AbortError"
          : mode === "start"
            ? "GenerationStartTimeout"
            : mode === "deadline"
              ? "TurnDeadline"
              : "GenerationStalled",
    });
    if (mode === "cancel") controller.abort();
    else t.mock.timers.tick(generationIdleMs - 25_000);
    await failed;
    assert.equal(s.cancelled, true);
    assert.equal(s.calls.length, 1);
  });
}

test("a streamed JSON decision becomes Sammy's action and prepares its reply once", async (t) => {
  const calls = setup(t, "openai-gpt-6.1-terra", [
    () => stream('{"kind":"say","text":"Sea otters eat urchins."}'),
  ]);
  const prepared: string[] = [];
  assert.deepEqual(await decide(prepared), { kind: "say", text: "Sea otters eat urchins." });
  assert.deepEqual(prepared, ["Sea otters eat urchins."]);
  assert.equal(calls.length, 1);
  const { body } = calls[0];
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.reasoning_effort, "medium");
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[0].content, /STATIC PERSONA/u);
  assert.equal(body.messages[1].role, "user");
  assert.match(body.messages[1].content, /What do otters eat\?/u);
  assert.match(body.messages[1].content, /Hi there!/u);
});

test("OpenAI Direct selections go to OpenAI without storage", async (t) => {
  const calls = setup(t, "direct:gpt-6.1-terra", [() => stream('{"kind":"say","text":"Direct."}')]);
  await decide();
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, "Bearer fixture-openai-key");
  assert.equal(calls[0].body.model, "gpt-6.1-terra");
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.reasoning_effort, "medium");
});

test("other Sammy selections go to DigitalOcean serverless inference", async (t) => {
  const serverless = setup(t, "deepseek-v4.1-flash", [() => stream('{"kind":"say","text":"Serverless."}')]);
  assert.deepEqual(await decide(), { kind: "say", text: "Serverless." });
  assert.equal(serverless[0].url, "https://inference.do-ai.run/v1/chat/completions");
  assert.equal(serverless[0].headers.Authorization, "Bearer fixture-do-key");
  assert.equal(serverless[0].body.model, "deepseek-v4.1-flash");
  assert.equal(serverless[0].body.reasoning_effort, "none");
  assert.equal("store" in serverless[0].body, false);
});

test("an invalid decision gets exactly one repair request", async (t) => {
  const calls = setup(t, "openai-gpt-6.1-terra", [
    () => stream('{"kind":"note","title":'),
    () => stream('{"kind":"say","text":"Repaired."}'),
  ]);
  assert.deepEqual(await decide(), { kind: "say", text: "Repaired." });
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.messages[0].content, /Return one complete JSON action\./u);
});

function selectedFileDecision() {
  const turn = request();
  turn.conversation.capabilities.project = true;
  turn.conversation.permissions.projects = true;
  turn.conversation.selectedAsset = {
    kind: "pdf",
    ref: "file:00000000-0000-4000-8000-000000000001",
    title: "Cloud journal",
  };
  turn.conversation.question = "Please move the date to the top.";
  return managedPrimaryDecision(scope, 0, "STATIC PERSONA", turn, new AbortController().signal, {
    deadline: Date.now() + 120_000,
    prepareReply() {},
  });
}

test("a selected file needs an explicit choice between editing and using it as input", async (t) => {
  const first = { kind: "project", brief: "Put the date at the top." };
  const fixed = { ...first, reviseAsset: true };
  const calls = setup(
    t,
    "deepseek-v4.1-flash",
    [first, fixed].map((o) => () => stream(JSON.stringify(o))),
  );
  assert.deepEqual(await selectedFileDecision(), fixed);
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.messages[0].content, /reviseAsset:true.*reviseAsset:false/);
});

test("a second ambiguous response cannot launch a project or create a new file", async (t) => {
  const ambiguous = () => stream('{"kind":"project","brief":"Use the attachment."}');
  const calls = setup(t, "deepseek-v4.1-flash", [ambiguous, ambiguous]);
  assert.equal((await selectedFileDecision()).kind, "say");
  assert.equal(calls.length, 2);
});

test("an explicit input, separate delivery, restore or question needs no extra decision", async (t) => {
  const options = [
    { kind: "project", reviseAsset: false, brief: "Make a chart using the table." },
    { kind: "project", separateFile: true, brief: "Make a second table." },
    { kind: "project", operation: "restore", assetRef: "file:00000000-0000-4000-8000-000000000001" },
    { kind: "say", text: "The title is above the date." },
  ];
  const calls = setup(
    t,
    "deepseek-v4.1-flash",
    options.map((o) => () => stream(JSON.stringify(o))),
  );
  for (const option of options) assert.deepEqual(await selectedFileDecision(), option);
  assert.equal(calls.length, options.length);
});

test("a failed repair falls back to a safe reply without a third request", async (t) => {
  const failed = setup(t, "openai-gpt-6.1-terra", [
    () => stream('{"kind":"say","text":'),
    () => stream('{"kind":"', "length"),
  ]);
  const fallback = await decide();
  assert.equal(failed.length, 2);
  assert.equal(fallback.kind, "say");
  assert.match(String(fallback.text), /couldn’t finish/u);
});

test("a 429 waits for the x-ratelimit-reset time before retrying", async (t) => {
  const calls = setup(t, "openai-gpt-6.1-terra", [
    () =>
      new Response("busy", {
        status: 429,
        headers: { "x-ratelimit-reset-requests": String((Date.now() + 100) / 1000) },
      }),
    () => stream('{"kind":"say","text":"After the wait."}'),
  ]);
  t.mock.method(Math, "random", () => 0);
  assert.deepEqual(await decide(), { kind: "say", text: "After the wait." });
  assert.equal(calls.length, 2);
  const waited = calls[1].at - calls[0].at;
  assert.ok(waited >= 1_200 && waited < 3_000, `waited ${waited} ms`);
});

test("chat requires the selected provider key and project work requires its own configuration", () => {
  const empty = { NODE_ENV: "test" } as const;
  const digitalOcean = { ...empty, DO_INFERENCE_API_KEY: "fixture-digitalocean" };
  const direct = { ...empty, OPENAI_API_KEY: "fixture-openai" };
  const project = {
    ...empty,
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({
      project: { "openai-gpt-6.1-terra": "00000000-0000-4000-8000-000000000123" },
    }),
  };
  assert.ok(
    modelJobs.sammy.options.includes("direct:gpt-6.1-terra") &&
      modelJobs.sammy.options.includes("openai-gpt-6.1-terra"),
  );
  for (const model of ["openai-gpt-6.1-terra", "deepseek-v4.1-flash"]) {
    assert.equal(modelOptionAvailable("sammy", model, empty), false);
    assert.equal(modelOptionAvailable("sammy", model, direct), false);
    assert.equal(modelOptionAvailable("sammy", model, digitalOcean), true);
  }
  assert.equal(modelOptionAvailable("sammy", "direct:gpt-6.1-terra", digitalOcean), false);
  assert.equal(modelOptionAvailable("sammy", "direct:gpt-6.1-terra", direct), true);
  assert.equal(modelOptionAvailable("project", "openai-gpt-6.1-terra", digitalOcean), false);
  assert.equal(modelOptionAvailable("project", "openai-gpt-6.1-terra", project), true);
  assert.equal(modelOptionAvailable("project", "direct:gpt-6.1-terra", project), false);
});
