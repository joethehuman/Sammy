import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { modelJobs, selectedModel } from "./household-models";
import {
  configureProjectTools,
  checkSessionQuota,
  HarnessCapacityError,
  IncompleteManagedReply,
  managedModel,
  ManagedProjectConnectionPending,
  ManagedReply,
  ManagedTerminalEvent,
  ProviderError,
  readManagedReply,
  readProjectReply,
  recoverManagedReceipt,
} from "./managed-provider";

test("capacity is classified separately from other session conflicts", async (t) => {
  const events: { event: string; tool: string; status: number; reason: string }[] = [];
  t.mock.method(console, "info", (line: string) => events.push(JSON.parse(line)));
  await assert.rejects(
    checkSessionQuota(Response.json({ id: "session_quota_exceeded" }, { status: 409 })),
    HarnessCapacityError,
  );
  await checkSessionQuota(Response.json({ id: "session_name_conflict" }, { status: 409 }));
  await checkSessionQuota(new Response("unexpected error body", { status: 409 }));
  assert.deepEqual(
    events.map(({ event, tool, status, reason }) => [event, tool, status, reason]),
    [["harness_error", "create", 409, "session_quota_exceeded"]],
  );
});

const terra = {
  agent: "opencode",
  egress: { allow_hosts: ["inference.do-ai.run"] },
  permissions: { default: "deny" },
  env: { MODEL: "openai-gpt-6.1-terra", OPENAI_BASE_URL: "https://inference.do-ai.run/v1" },
  secrets: { OPENAI_API_KEY: { url: "https://inference.do-ai.run/v1" } },
};
const child = {
  ...terra,
  permissions: { default: "allow" },
  env: { ...terra.env, MODEL: "deepseek-v4-pro-0813" },
};
const event = (i: number, type: string, data: Record<string, unknown> = {}, run_id = "run") => ({
  event_id: i.toString().padStart(26, "0"),
  session_id: "session",
  run_id,
  type,
  data,
});
const token = (text: string, reasoning = false) => ({ text, is_reasoning: reasoning });

test("routed usage and model attribution follow the reader that finishes the run", () => {
  const router = "router:sammy-files-open-v1";
  const kimi = "kimi-k3.1-pro";
  const glm = "glm-5.3";
  for (const [models, expected] of [
    [[kimi], kimi],
    [[kimi, glm], undefined],
    [[router], undefined],
  ] as const) {
    for (const viaReplay of [false, true]) {
      const usage: Array<{ model: string | undefined; output: unknown }> = [];
      const live = new ManagedReply("session", "run", router, null, (units, model) =>
        usage.push({ model, output: units.output_tokens }),
      );
      const winner = viaReplay ? live.replayFromStart() : live;
      if (viaReplay) {
        live.accept(event(1, "run.started"));
        live.accept(event(2, "run.usage_recorded", { model_id: glm }));
      }
      winner.accept(event(1, "run.started"));
      winner.accept(event(2, "run.token_delta", token("Verified result")));
      models.forEach((model_id, i) => winner.accept(event(i + 3, "run.usage_recorded", { model_id })));
      winner.accept(event(7, "run.completed", { total_tokens_in: 5, total_tokens_out: 2 }));
      if (viaReplay) {
        live.useVerifiedReplay(winner);
        live.useVerifiedReplay(winner);
      }
      assert.equal(live.actualModel, expected);
      assert.deepEqual(usage, [{ model: expected, output: 2 }]);
    }
  }
});

test("only final text from the named run and verified model survives tool use and replay", () => {
  const r = new ManagedReply("session", "run", "terra");
  const rows = [
    event(1, "run.started"),
    event(2, "run.token_delta", token("working")),
    event(3, "run.tool_call_started"),
    event(4, "run.token_delta", token("private", true)),
    event(5, "run.token_delta", token("another family"), "other"),
    event(6, "run.token_delta", token("Safe")),
    event(6, "run.token_delta", token("Safe")),
    event(7, "run.token_delta", token(" answer")),
    event(8, "run.usage_recorded", { model_id: "terra" }),
    event(9, "run.completed"),
  ];
  for (const row of rows.slice(0, -1)) assert.equal(r.accept(row), false);
  assert.equal(r.accept(rows.at(-1)!), true);
  assert.equal(r.text, "Safe answer");
  assert.equal(r.cursor, event(9, "").event_id);
});

test("project activity follows the named run and uses only known activity labels", () => {
  const activity: string[] = [];
  const reply = new ManagedReply("session", "run", "terra", null, undefined, undefined, (phase) =>
    activity.push(phase),
  );
  for (const row of [
    event(1, "run.started"),
    event(2, "run.token_delta", token("private reasoning", true)),
    event(3, "run.tool_call_started", {
      name: "family_search",
      tool_call_id: "search",
      input: { query: "private query" },
    }),
    event(4, "run.tool_call_started", { name: "bash", tool_call_id: "command" }, "unrelated-run"),
    event(5, "run.tool_call_started", { name: "read", tool_call_id: "file" }),
    event(6, "run.tool_call_completed", { tool_call_id: "file" }),
    event(7, "run.tool_call_completed", { tool_call_id: "search", summary: "private tool output" }),
    event(8, "run.token_delta", token("more private reasoning", true)),
    event(9, "run.tool_call_started", { name: "unknown private tool" }),
    event(10, "run.token_delta", token("draft")),
    event(11, "run.token_delta", token(" continues")),
  ])
    reply.accept(row);
  assert.deepEqual(activity, [
    "starting",
    "thinking",
    "searching_web",
    "reading_files",
    "searching_web",
    "next_step",
    "thinking",
    "using_tool",
    "drafting",
  ]);
});

test("truncated, interrupted, and wrong-model streams cannot produce a final answer", () => {
  const r = new ManagedReply("session", "run", "terra");
  r.accept(event(1, "run.token_delta", token("partial")));
  assert.throws(() => r.accept(event(2, "run.completed")), IncompleteManagedReply);
  assert.throws(() => r.accept(event(3, "run.usage_recorded", { model_id: "wrong" })));
  assert.throws(() => r.accept(event(4, "run.human_input_requested")));
  assert.throws(() => r.accept(event(5, "run.failed")));
});

test("an empty terminal event after a replacement input never releases a draft", () => {
  const reply = new ManagedReply("session", "run", "terra");
  reply.accept(event(1, "run.started"));
  assert.throws(
    () => reply.accept(event(2, "run.completed")),
    (error) => error instanceof IncompleteManagedReply && error.missing === "text",
  );
  assert.equal(reply.complete, false);
});

test("only a matching native terminal with an explicit upstream failure can defer the project", () => {
  for (const [data, reason] of [
    [{ message: "OpenCode provider HTTP 429 rate limit exceeded" }, "native_rate_limit"],
    [{ code: 429 }, "native_rate_limit"],
    [
      { code: 1, message: "OpenCode model provider HTTP 503 Service Unavailable: stream connection closed" },
      "native_upstream_http_503",
    ],
    [
      { code: 1, message: "OpenCode model provider returned 502 Bad Gateway during streaming connection" },
      "native_upstream_http_502",
    ],
    [
      { code: 1, message: "OpenCode model provider stream got HTTP 504 Gateway Timeout" },
      "native_upstream_http_504",
    ],
    [{ code: 1, message: "Provider HTTP 403" }, undefined],
    [{ code: 503, message: "Unavailable" }, undefined],
    [
      {
        code: 1,
        message: "Shell command failed while checking OpenCode model provider 503 unavailable stream",
      },
      undefined,
    ],
    [{ code: 1, message: "OpenCode tool call returned 503 unavailable stream from model provider" }, undefined],
    [{ code: 1, message: "OpenCode model provider received 500, connection unavailable" }, undefined],
    [{ code: 1, message: "OpenCode model provider connection unavailable (502 or 503)" }, undefined],
  ] as const) {
    const reply = new ManagedReply("session", "run", "terra");
    reply.accept(event(1, "run.started"));
    const terminal = event(2, "run.failed", data);
    assert.equal(reply.accept({ ...terminal, session_id: "other" }), false);
    assert.equal(reply.accept({ ...terminal, run_id: "other" }), false);
    assert.throws(
      () => reply.accept(terminal),
      (error) =>
        error instanceof ManagedTerminalEvent &&
        error.retryReason === reason &&
        error.cursor === terminal.event_id,
    );
  }
});

test("stream reconnect keeps the confirmed cursor and avoids duplicate partial answers", async (t) => {
  const initial = process.env.SAMMY_WORKSPACE_TOKEN;
  const auth = process.env.SAMMY_WORKSPACE_AUTH;
  process.env.SAMMY_WORKSPACE_AUTH = "token";
  process.env.SAMMY_WORKSPACE_TOKEN = "fixture";
  t.after(() => {
    if (initial === undefined) delete process.env.SAMMY_WORKSPACE_TOKEN;
    else process.env.SAMMY_WORKSPACE_TOKEN = initial;
    if (auth === undefined) delete process.env.SAMMY_WORKSPACE_AUTH;
    else process.env.SAMMY_WORKSPACE_AUTH = auth;
  });
  let requests = 0;
  const text = (items: ReturnType<typeof event>[]) =>
    items.map((item) => "data: " + JSON.stringify(item) + "\r\n\r\n").join("");
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const first = ++requests === 1;
    assert.equal(headers.get("Last-Event-ID"), first ? "0".repeat(26) : event(2, "").event_id);
    const rows = first
      ? [event(1, "run.started"), event(2, "run.token_delta", token("Sea"))]
      : [
          event(2, "run.token_delta", token("Sea")),
          event(3, "run.token_delta", token(" turtle")),
          event(4, "run.usage_recorded", { model_id: "terra" }),
          event(5, "run.completed"),
        ];
    return new Response(text(rows), { headers: { "content-type": "text/event-stream" } });
  });
  assert.equal(
    await readManagedReply(new ManagedReply("session", "run", "terra"), AbortSignal.timeout(2500)),
    "Sea turtle",
  );
  assert.equal(requests, 2);
});

test("an accepted run with a silent first HTTP connection recovers from the stored event log", async (t) => {
  const tokenBefore = process.env.SAMMY_WORKSPACE_TOKEN;
  process.env.SAMMY_WORKSPACE_TOKEN = "fixture";
  t.after(() => {
    if (tokenBefore === undefined) delete process.env.SAMMY_WORKSPACE_TOKEN;
    else process.env.SAMMY_WORKSPACE_TOKEN = tokenBefore;
  });
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (++count === 1) {
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
      );
    }
    assert.match(url, /replay_only=true&replay_from=0{26}$/);
    const rows = [
      event(1, "run.started"),
      event(2, "run.token_delta", token("Recovered")),
      event(3, "run.usage_recorded", { model_id: "terra" }),
      event(4, "run.completed"),
    ];
    return new Response(rows.map((item) => "data: " + JSON.stringify(item) + "\n\n").join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  assert.equal(
    await readManagedReply(new ManagedReply("session", "run", "terra"), AbortSignal.timeout(2000), 50),
    "Recovered",
  );
  assert.equal(count, 2);
});

test("per-run billing includes separately reported cache reads just once", () => {
  const calls: unknown[] = [];
  const r = new ManagedReply("session", "run", "terra", null, (u) => calls.push(u));
  r.accept(event(1, "run.started"));
  r.accept(event(2, "run.token_delta", token("Ready")));
  for (let n = 3; n < 6; n++)
    r.accept(event(n, "run.usage_recorded", { model_id: "terra", usage: { cached_input_tokens: 7936 } }));
  const completed = event(6, "run.completed", {
    total_tokens_in: 394,
    total_tokens_out: 58,
    total_cache_read_input_tokens: 7936,
  });
  assert.equal(r.accept(completed), true);
  r.accept(completed);
  assert.deepEqual(calls, [
    {
      input_tokens: 8330,
      output_tokens: 58,
      input_tokens_details: { cached_tokens: 7936, cache_write_tokens: 0 },
    },
  ]);
});

test("the cleanup worker verifies the recorded computer name before deleting", async (t) => {
  const tokenBefore = process.env.SAMMY_WORKSPACE_TOKEN;
  process.env.SAMMY_WORKSPACE_TOKEN = "fixture";
  t.after(() => {
    if (tokenBefore === undefined) delete process.env.SAMMY_WORKSPACE_TOKEN;
    else process.env.SAMMY_WORKSPACE_TOKEN = tokenBefore;
  });
  const remote = "00000000-0000-4000-8000-000000000001";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    requests.push(String(init.method));
    return Response.json({
      session: { session_id: remote, name: "different-household", config_id: "configuration" },
    });
  });
  const { removeManagedSession } = await import("./managed-provider");
  await assert.rejects(removeManagedSession("binding", "configuration", remote), /identity/);
  assert.deepEqual(requests, ["GET"]);
});

function fixtureSender(t: import("node:test").TestContext) {
  const previous = process.env.SAMMY_WORKSPACE_TOKEN;
  process.env.SAMMY_WORKSPACE_TOKEN = "fixture";
  t.after(() => {
    if (previous === undefined) delete process.env.SAMMY_WORKSPACE_TOKEN;
    else process.env.SAMMY_WORKSPACE_TOKEN = previous;
  });
}

const encodeEvent = (e: ReturnType<typeof event>) =>
  new TextEncoder().encode("data: " + JSON.stringify(e) + "\n\n");

test("ambiguous input recovery rejects older receipts even when retrying the identical prompt", async (t) => {
  fixtureSender(t);
  const oldRun = randomUUID(),
    accepted = randomUUID(),
    prompt = "Same step";
  const start = (i: number, run: string) => event(i, "run.started", { agent: prompt }, run);
  const floor = event(5, "").event_id;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url).searchParams.get("replay_from"), floor);
    return new Response(
      Buffer.concat([start(1, oldRun), start(5, oldRun), start(6, accepted)].map(encodeEvent)),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  assert.equal(await recoverManagedReceipt("session", floor, prompt, AbortSignal.timeout(1000)), accepted);
});

test("a project reader reconnects after authorization rejects its exact accepted run", async (t) => {
  fixtureSender(t);
  const cursors: string[] = [];
  const partial = [event(1, "run.started"), event(2, "run.token_delta", token("Ready"))];
  const rest = [
    event(3, "run.token_delta", token(".")),
    event(4, "run.usage_recorded", { model_id: "helper" }),
    event(5, "run.completed"),
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.match(new URL(url).pathname, /sessions\/session\/events$/);
    assert.equal(init.method, undefined);
    cursors.push(new Headers(init.headers).get("Last-Event-ID") ?? "");
    if (cursors.length === 2 || cursors.length === 3) return new Response(null, { status: 401 });
    return new Response(Buffer.concat((cursors.length === 1 ? partial : rest).map(encodeEvent)), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const reply = new ManagedReply("session", "run", "helper");
  assert.equal(await readProjectReply(reply, AbortSignal.timeout(3000)), "Ready.");
  assert.deepEqual(cursors, [event(0, "").event_id, ...Array(3).fill(partial[1].event_id)]);
});

test("auth and transport exhaustion defer the accepted run while explicit access denial fails", async (t) => {
  fixtureSender(t);
  let status = 503;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  const read = () => readProjectReply(new ManagedReply("session", "run", "helper"), AbortSignal.timeout(3000));
  await assert.rejects(
    read(),
    (error) => error instanceof ManagedProjectConnectionPending && error.reason === "event_transport",
  );
  status = 401;
  await assert.rejects(
    read(),
    (error) => error instanceof ManagedProjectConnectionPending && error.reason === "event_auth",
  );
  status = 403;
  await assert.rejects(read(), (error) => error instanceof ProviderError && error.status === 403);
});

test("project rescue can observe a matching terminal failure missed by the live cursor", async (t) => {
  fixtureSender(t);
  const baseline = event(1, "").event_id;
  const started = event(2, "run.started");
  const liveOnly = event(6, "run.log", { message: "progress" });
  const failed = event(5, "run.failed", { code: 429 });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const params = new URL(url).searchParams;
    if (params.has("replay_only")) {
      assert.equal(params.get("replay_from"), baseline);
      const sibling = event(3, "run.failed", { code: 429 }, "other");
      return new Response(Buffer.concat([started, sibling, failed].map(encodeEvent)), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encodeEvent(started));
          controller.enqueue(encodeEvent(liveOnly));
          init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const reply = new ManagedReply("session", "run", "helper", baseline);
  await assert.rejects(
    readManagedReply(reply, AbortSignal.timeout(2000), 1000, 30),
    (error) =>
      error instanceof ManagedTerminalEvent &&
      error.retryReason === "native_rate_limit" &&
      error.cursor === failed.event_id,
  );
  assert.equal(reply.cursor, liveOnly.event_id);
  assert.equal(reply.complete, false);
});

test("a project live completion missing its start uses the independent replay checkpoint immediately", async (t) => {
  fixtureSender(t);
  const started = event(1, "run.started");
  const prefix = event(2, "run.token_delta", token("Verified"));
  const suffix = event(3, "run.token_delta", token(" reply"));
  const model = event(5, "run.usage_recorded", { model_id: "helper" });
  const completed = event(6, "run.completed", { total_tokens_in: 3, total_tokens_out: 2 });
  const liveOnly = event(4, "run.token_delta", token("Unverified draft"));
  const opened: Array<{ cursor: string | null; device: string | null }> = [];
  const traces: unknown[] = [],
    usage: unknown[] = [];
  let live!: ReadableStreamDefaultController<Uint8Array>;
  const stream = (...rows: ReturnType<typeof event>[]) =>
    new Response(Buffer.concat(rows.map(encodeEvent)), { headers: { "content-type": "text/event-stream" } });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const cursor = new URL(url).searchParams.get("replay_from");
    opened.push({ cursor, device: new Headers(init.headers).get("X-Device-UUID") });
    assert.equal(init.method, undefined);
    if (!cursor)
      return new Response(
        new ReadableStream({
          start(controller) {
            live = controller;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (cursor === event(0, "").event_id) {
      setImmediate(() => {
        for (const row of [liveOnly, model, completed]) live.enqueue(encodeEvent(row));
        live.close();
      });
      return stream(started, prefix);
    }
    assert.equal(cursor, prefix.event_id);
    return stream(prefix, suffix, model, completed);
  });
  const reply = new ManagedReply("session", "run", "helper", null, (entry) => usage.push(entry));
  assert.equal(
    await readManagedReply(reply, AbortSignal.timeout(1500), 1000, 60, (entry) => traces.push(entry)),
    "Verified reply",
  );
  assert.deepEqual(
    opened.map((row) => row.cursor),
    [null, event(0, "").event_id, prefix.event_id],
  );
  assert.ok(opened[0].device && opened.every((row) => row.device === opened[0].device));
  assert.equal(reply.delivery, "replay");
  assert.equal(usage.length, 1);
  assert.match(JSON.stringify(traces), /incomplete_reply_missing_start/);
});

test("an incomplete independent project replay leaves a healthy live reader running", async (t) => {
  fixtureSender(t);
  const rows = [
    event(1, "run.started"),
    event(2, "run.token_delta", token("Ready.")),
    event(3, "run.usage_recorded", { model_id: "helper" }),
    event(4, "run.completed"),
  ];
  let live!: ReadableStreamDefaultController<Uint8Array>;
  let replay = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (new URL(url).searchParams.has("replay_only")) {
      replay++;
      setImmediate(() => {
        for (const row of rows) live.enqueue(encodeEvent(row));
        live.close();
      });
      return new Response(Buffer.concat(rows.slice(1).map(encodeEvent)), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          live = controller;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const reply = new ManagedReply("session", "run", "helper");
  assert.equal(await readManagedReply(reply, AbortSignal.timeout(1500), 1000, 30), "Ready.");
  assert.equal(replay, 1);
  assert.equal(reply.delivery, "live");
});

test("project completion recovery does not trust a second unverified terminal", async (t) => {
  fixtureSender(t);
  let replay = 0;
  const rows = [
    event(1, "run.token_delta", token("Unverified")),
    event(2, "run.usage_recorded", { model_id: "helper" }),
    event(3, "run.completed"),
  ];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (new URL(url).searchParams.has("replay_only")) replay++;
    return new Response(Buffer.concat(rows.map(encodeEvent)), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const reply = new ManagedReply("session", "run", "helper");
  await assert.rejects(
    readProjectReply(reply, AbortSignal.timeout(1500)),
    (error) => error instanceof IncompleteManagedReply && error.missing === "start",
  );
  assert.equal(replay, 1);
  assert.equal(reply.complete, false);
});

test("a stalled live connection stays open while independent replay verifies the answer, order, model and usage", async (t) => {
  fixtureSender(t);
  const usage: unknown[] = [];
  const seen: string[] = [];
  let live!: ReadableStreamDefaultController<Uint8Array>;
  let liveSignal!: AbortSignal;
  const timestamp = new Date(Date.now() - 1500).toISOString();
  const completedAt = new Date(Date.parse(timestamp) + 125).toISOString();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url);
    assert.match(path.pathname, /\/events$/);
    assert.equal(init.method ?? "GET", "GET");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Accept-Encoding"), "identity");
    if (!path.searchParams.has("replay_only")) {
      seen.push("live");
      liveSignal = init.signal!;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            live = controller;
            live.enqueue(encodeEvent({ ...event(1, "run.started"), timestamp } as ReturnType<typeof event>));
            live.enqueue(encodeEvent(event(2, "run.token_delta", token("Sea"))));
            live.enqueue(encodeEvent(event(90, "run.token_delta", token("Sibling material"), "other")));
            liveSignal.addEventListener("abort", () => controller.error(liveSignal.reason), { once: true });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    seen.push("replay");
    assert.equal(liveSignal.aborted, false);
    assert.equal(path.searchParams.get("replay_from"), event(0, "").event_id);
    live.enqueue(encodeEvent(event(3, "run.token_delta", token(" ot"))));
    // The same frames arrive at different times on separate HTTP readers. The
    // full verified transcript may win, and the late live prefix remains private.
    const rows = [
      { ...event(1, "run.started"), timestamp },
      event(2, "run.token_delta", token("Sea")),
      event(3, "run.token_delta", token(" ot")),
      event(4, "run.token_delta", token("private", true)),
      event(5, "run.token_delta", token("ter")),
      event(91, "run.token_delta", token("Sibling material"), "other"),
      event(6, "run.usage_recorded", { model_id: "terra" }),
      { ...event(7, "run.completed", { total_tokens_in: 11, total_tokens_out: 3 }), timestamp: completedAt },
    ];
    return new Response(rows.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const reply = new ManagedReply("session", "run", "terra", null, (u) => usage.push(u));
  assert.equal(await readManagedReply(reply, AbortSignal.timeout(2000), 1000, 25), "Sea otter");
  assert.deepEqual(seen, ["live", "replay"]);
  assert.equal(liveSignal.aborted, true);
  assert.equal(reply.delivery, "replay");
  assert.equal(reply.cursor, event(7, "").event_id);
  assert.equal(reply.nativeMs, 125);
  assert.ok((reply.providerClockGapMs ?? 0) >= 1300);
  assert.equal(usage.length, 1);
  assert.equal(reply.text, "Sea otter");
});

test("cancel closes both in-flight readers before any candidate or usage is released", async (t) => {
  fixtureSender(t);
  const stop = new AbortController();
  const lanes: AbortSignal[] = [];
  const reply = new ManagedReply("session", "run", "terra", null, () => assert.fail("Unexpected usage"));
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    lanes.push(signal);
    if (lanes.length === 2) queueMicrotask(() => stop.abort());
    return new Promise<Response>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  await assert.rejects(readManagedReply(reply, stop.signal, 1000, 25), { name: "AbortError" });
  assert.equal(lanes.length, 2);
  assert.ok(lanes.every((s) => s.aborted));
  assert.equal(reply.complete, false);
});

test("the live reader can win while a pending replay is cancelled without blocking the result", async (t) => {
  fixtureSender(t);
  let live!: ReadableStreamDefaultController<Uint8Array>;
  let replaySignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (!new URL(url).searchParams.has("replay_only")) {
      return new Response(
        new ReadableStream({
          start(c) {
            live = c;
            live.enqueue(encodeEvent(event(1, "run.started")));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    replaySignal = init.signal!;
    for (const row of [
      event(2, "run.token_delta", token("Ready")),
      event(3, "run.usage_recorded", { model_id: "terra" }),
      event(4, "run.completed"),
    ])
      live.enqueue(encodeEvent(row));
    return new Promise<Response>((_, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
    );
  });
  const r = new ManagedReply("session", "run", "terra");
  assert.equal(await readManagedReply(r, AbortSignal.timeout(2000), 1000, 25), "Ready");
  assert.equal(r.delivery, "live");
  assert.equal(replaySignal?.aborted, true);
});

test("a late stall still has replay after five empty checks", async (t) => {
  fixtureSender(t);
  let probes = 0;
  const rows = [
    event(1, "run.started"),
    event(2, "run.token_delta", token("Ready")),
    event(3, "run.usage_recorded", { model_id: "terra" }),
    event(4, "run.completed"),
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (!new URL(url).searchParams.has("replay_only")) {
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
      );
    }
    return new Response(++probes < 6 ? "" : Buffer.concat(rows.map(encodeEvent)), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  assert.equal(
    await readManagedReply(new ManagedReply("session", "run", "terra"), AbortSignal.timeout(3000), 2000, 8),
    "Ready",
  );
  assert.equal(probes, 6);
});

test("project MCP can reach only this application's tool endpoint with its own bound secret", (t) => {
  const previous = process.env.BETTER_AUTH_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = previous;
  });
  process.env.BETTER_AUTH_URL = "https://sammy.example";
  const url = "https://sammy.example/api/project-tools/mcp";
  const server = { name: "family", url, auth: { header: "Authorization", secret: "FAMILY_MCP_TOKEN" } };
  const manifest = {
    ...child,
    tools: [server],
    secrets: { ...child.secrets, FAMILY_MCP_TOKEN: { url } },
    egress: { allow_hosts: ["sammy.example", "inference.do-ai.run"] },
  };
  assert.equal(managedModel(manifest, "project"), child.env.MODEL);
  assert.equal(
    managedModel({ ...manifest, env: { ...child.env, MODEL: "router:sammy-files-open-v1" } }, "project"),
    "router:sammy-files-open-v1",
  );
  for (const bad of [
    child,
    { ...manifest, skills: ["shell"] },
    { ...manifest, permissions: { default: "deny" } },
    { ...manifest, env: { ...manifest.env, ACCESS_TOKEN: "x" } },
    { ...manifest, env: { ...manifest.env, OPENAI_BASE_URL: "https://other.invalid" } },
    { ...manifest, secrets: { OPENAI_API_KEY: {} } },
    { ...manifest, egress: "unrestricted" },
    { ...manifest, egress: { allow_hosts: ["api.openai.com"] } },
    { ...manifest, permissions: { default: "allow", rules: [{ tool: "bash", action: "allow" }] } },
  ])
    assert.throws(() => managedModel(bad, "project"));
  const base = "https://api.openai.com/v1";
  const direct = {
    ...manifest,
    env: { MODEL: "gpt-6.1-terra", OPENAI_BASE_URL: base },
    secrets: { ...manifest.secrets, OPENAI_API_KEY: { url: base } },
    egress: { allow_hosts: ["sammy.example", "api.openai.com"] },
  };
  assert.equal(managedModel(direct, "project", "direct:gpt-6.1-terra"), "gpt-6.1-terra");
  assert.throws(() => managedModel(direct, "project", "openai-gpt-6.1-terra"));
  assert.throws(() => managedModel(manifest, "project", "direct:gpt-6.1-terra"));
  assert.throws(() =>
    managedModel({ ...direct, secrets: manifest.secrets }, "project", "direct:gpt-6.1-terra"),
  );
  assert.throws(() => managedModel({ ...direct, tools: [] }, "project", "direct:gpt-6.1-terra"));
  assert.equal(selectedModel({}, "image"), "openai-gpt-image-2");
  for (const [name, job] of Object.entries(modelJobs)) {
    // Background extraction and review are DigitalOcean-only, even for GPT.
    if (name === "memory" || name === "memoryReview") {
      assert.ok(
        job.options.every((model) => !model.startsWith("direct:")),
        name,
      );
      continue;
    }
    for (const selection of job.options.filter((model) => model.startsWith("openai-gpt-")))
      assert.ok(job.options.includes("direct:" + selection.slice("openai-".length)), selection);
  }
  for (const change of [
    { tools: [{ ...server, url: "https://sammy.example/admin" }] },
    { tools: [{ ...server, auth: { secret: "OPENAI_API_KEY" } }] },
    { tools: [server, server] },
    { secrets: { ...manifest.secrets, FAMILY_MCP_TOKEN: { url: "https://sammy.example/" } } },
    { egress: { allow_hosts: ["sammy.example", "other.example"] } },
  ])
    assert.throws(() => managedModel({ ...manifest, ...change }, "project"));
  for (const origin of [
    "http://sammy.example",
    "https://sammy.example:444",
    "https://sammy.example/path",
    "https://sammy.example/?input=bad",
    "https://sammy.example/#part",
    "https://account@sammy.example",
  ]) {
    process.env.BETTER_AUTH_URL = origin;
    assert.throws(() => managedModel(manifest, "project"));
  }
});

test("project credentials authenticate the exact profile, turn, and remote session", async (t) => {
  const { issueProjectToolToken, readProjectToolToken } = await import("./project-tool-token");
  const previous = process.env.BETTER_AUTH_SECRET;
  t.after(() => {
    if (previous === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = previous;
  });
  process.env.BETTER_AUTH_SECRET = randomUUID();
  const scope = { profileId: randomUUID(), turnId: randomUUID(), sessionId: randomUUID() };
  const token = issueProjectToolToken(scope);
  assert.deepEqual(readProjectToolToken(token), scope);
  for (const field of Object.values(scope))
    assert.equal(readProjectToolToken(token.replace(field, randomUUID())), null);
  assert.equal(readProjectToolToken("unbound-project"), null);
});

test("native project setup preserves the inference slot and verifies the remote update receipt", async (t) => {
  const binding = randomUUID(),
    remote = randomUUID(),
    config = randomUUID(),
    update = randomUUID();
  const session = {
    name: "sammy-" + binding,
    session_id: remote,
    config_id: config,
    update: { update_id: update, state: "APPLIED" },
  };
  const fetch = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "https://api.digitalocean.com/v2/harness-runtime/sessions/" + remote);
    if (init?.method === "GET") return Response.json({ session });
    assert.equal(init?.method, "PATCH");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(JSON.parse(body.manifest_yaml), {
      secrets: { OPENAI_API_KEY: {}, FAMILY_MCP_TOKEN: "fixture" },
    });
    return Response.json(
      { outcome: "ACCEPTED", session: { ...session, update: { update_id: update, state: "PENDING" } } },
      { status: 202 },
    );
  });
  const setup = () =>
    configureProjectTools(binding, remote, config, "fixture", AbortSignal.timeout(8_000), "fake-sender");
  await setup();
  assert.equal(fetch.mock.callCount(), 2);
  fetch.mock.mockImplementation(async () => Response.json({ outcome: "UNCHANGED", session }));
  await setup();
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementation(async () =>
    Response.json({ outcome: "UNCHANGED", session: { ...session, session_id: randomUUID() } }),
  );
  await assert.rejects(setup, /Unexpected managed session identity/);
});
