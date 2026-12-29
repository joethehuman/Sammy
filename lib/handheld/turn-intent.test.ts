import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { db } from "../db";
import { askDecisions, decisionsRequest, readDecisions, type Answers } from "../openai-decisions";
import { intentQuestions, interpretTurn, turnEvidence, understandTurn, type TurnState } from "./turn-intent";
import { resolvedAlert } from "../handheld-action";
import { timerQuantity } from "./timer-quantity";

const state: TurnState = { text: "Could we chat instead?", channel: "call", queued: "Take a note." };
function choices(s: TurnState, action = "talk", pending = "keep", which = "latest"): Answers {
  const values: Record<string, string> = { action, pending, which };
  return Object.fromEntries(
    intentQuestions(s).map((q) => [q.name, { value: values[q.name], confidence: 0.25 }]),
  );
}

test("one choice on an ordinary turn, including an informal game request", () => {
  const s: TurnState = { channel: "call", text: "I want to play the swim game." };
  const questions = intentQuestions(s);
  assert.deepEqual(
    questions.map((q) => q.name),
    ["action"],
  );
  const catalog = questions[0].options;
  assert.match(catalog.swims, /swim/i);
  assert.match(catalog.hoops, /basket/i);
  assert.match(catalog.questions, /guess/i);
  assert.match(catalog.questions, /this specific game or acceptance of its offer/);
  assert.match(questions[0].instructions, /delegate to make or change a game, talk to discuss ideas/);
  // The model picks. The application binds that choice to real controls
  // without voting on it again or matching the user's words.
  for (const game of ["swims", "hoops", "questions", "choose"])
    assert.deepEqual(interpretTurn(s, choices(s, game)).plan, { kind: "game", game });
  assert.deepEqual(interpretTurn(s, choices(s, "delegate")).plan, { kind: "work" });
  assert.deepEqual(interpretTurn(s, choices(s, "talk")).plan, { kind: "talk" });
  assert.deepEqual(interpretTurn(s, choices(s, "end")).plan, { kind: "end" });
  assert.deepEqual(interpretTurn(s, choices(s, "retract")).plan, { kind: "talk", retracted: true });
});

test("game moves and queue edits only appear when the caller can use them", () => {
  const s: TurnState = { channel: "call", text: "That's it!" };
  assert.equal(intentQuestions(s)[0].options.correct, undefined);
  const prompt = { gamePhase: "guess", gameCount: 7, gameText: "Is it a kettle?" } as const;
  const guess = { ...s, round: prompt.gamePhase, roundPrompt: prompt };
  assert.ok(intentQuestions(guess)[0].options.correct);
  assert.deepEqual(interpretTurn(guess, choices(guess, "correct")).plan, {
    kind: "round",
    move: { meaning: "correct", prompt },
  });
  assert.deepEqual(interpretTurn(guess, choices(guess, "leave")).plan, { kind: "round", move: "leave" });
  const queue = { ...state, earlier: ["Set a timer.", "Make a birthday card."] };
  assert.deepEqual(
    intentQuestions(queue).map((q) => q.name),
    ["action", "pending", "which"],
  );
  assert.deepEqual(interpretTurn(queue, choices(queue, "delegate", "replace", "older2")), {
    plan: { kind: "work" },
    edit: "replace",
    pendingIndex: 2,
  });
  assert.deepEqual(interpretTurn(queue, choices(queue, "talk", "withdraw", "all")), {
    plan: { kind: "withdraw" },
    edit: "withdraw",
    pendingIndex: "all",
  });
  assert.deepEqual(interpretTurn(queue, choices(queue, "end", "withdraw", "latest")), {
    plan: { kind: "end", retracted: true },
    edit: "withdraw",
    pendingIndex: 0,
  });
  assert.deepEqual(interpretTurn(queue, choices(queue)), { plan: { kind: "talk" }, edit: "keep" });
  assert.deepEqual(interpretTurn(queue, choices(queue, "delegate", "replace", "unclear")), {
    plan: { kind: "clarify", reason: "replacement" },
    edit: "withdraw",
    pendingIndex: "all",
  });
});

test("only application state has developer priority, project questions stay data", () => {
  const s: TurnState = {
    channel: "call",
    text: "Purple!",
    projects: [{ title: "Paper kite", status: "waiting", prompt: "What color?" }],
    previous: "Ready for your color.",
  };
  const { input } = decisionsRequest(turnEvidence(s), intentQuestions(s));
  assert.deepEqual(
    input.map((v) => v.role),
    ["developer", "user", "assistant", "user"],
  );
  assert.doesNotMatch(JSON.stringify(input[0]), /Paper kite|Purple|color/);
  assert.match(JSON.stringify(input[1]), /Paper kite.*What color/);
  assert.equal(input.at(-1)?.content, s.text);
});

test("a missing device decision never silently releases an unsettled write", async () => {
  const signal = new AbortController().signal;
  const current = process.env.SAMMY_DECISIONS;
  try {
    process.env.SAMMY_DECISIONS = "off";
    assert.equal(await understandTurn({ channel: "call", text: "Let's play." }, "fixture", signal), undefined);
    assert.deepEqual(await understandTurn(state, "fixture", signal), {
      plan: { kind: "clarify", reason: "replacement" },
      edit: "withdraw",
      pendingIndex: "all",
    });
  } finally {
    if (current === undefined) delete process.env.SAMMY_DECISIONS;
    else process.env.SAMMY_DECISIONS = current;
  }
});

test("Decisions validates every answer, meters once, and treats errors as unavailable", async (t) => {
  const saved = { ...process.env };
  process.env.OPENAI_API_KEY = "synthetic";
  delete process.env.SAMMY_DECISIONS;
  t.after(() => {
    for (const key of ["OPENAI_API_KEY", "SAMMY_DECISIONS"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const usage: unknown[][] = [];
  t.mock.method(db, "connect", async () => ({
    async query(sql: string, values: unknown[]) {
      if (sql.includes("INSERT INTO profile_usage_events")) usage.push(values);
      return { rows: [{ restricted: true }] };
    },
    release() {},
  }));
  const questions = intentQuestions(state);
  const answers = Object.entries(choices(state))
    .map(([name, a]) => ({ name, type: "choice", choice: a.value, confidence: a.confidence }))
    .reverse();
  const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/decisions");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "gpt-6-luna");
    assert.equal(JSON.stringify(body).includes("fictional"), false);
    return Response.json(
      {
        answers,
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 300, cache_write_tokens: 200 },
          output_tokens: 0,
        },
      },
      { headers: { "x-request-id": "test-request", "openai-processing-ms": "82" } },
    );
  });
  const timings: unknown[] = [];
  const ask = (signal = AbortSignal.timeout(2000)) =>
    askDecisions(
      "live_intent",
      "fictional",
      turnEvidence(state),
      questions,
      signal,
      ({ requestMs, ...rest }) => {
        assert.ok(requestMs >= 0);
        timings.push(rest);
      },
    );
  assert.deepEqual({ ...(await ask()) }, choices(state));
  assert.deepEqual(timings, [{ status: 200, providerMs: 82 }]);
  await turn();
  assert.deepEqual(usage[0].slice(0, 4), [
    "fictional",
    "openai:test-request",
    "openai",
    "gpt-6-luna/decisions",
  ]);
  assert.deepEqual(JSON.parse(String(usage[0][4])), {
    input_tokens: 500,
    cached_input_tokens: 300,
    cache_write_tokens: 200,
  });
  assert.ok(Math.abs(Number(usage[0][5]) - 0.000078) < 1e-12);
  for (const invalid of [
    { confidence: -0.1 },
    { confidence: 1.1 },
    { confidence: "0.9" },
    { choice: "bad" },
    { name: "__proto__" },
    { type: "refusal" },
    { name: answers[1].name },
  ])
    assert.equal(readDecisions(questions, [{ ...answers[0], ...invalid }, ...answers.slice(1)]), undefined);
  assert.equal(readDecisions(questions, answers.slice(1)), undefined);
  assert.equal(await ask(AbortSignal.abort()), undefined);
  process.env.SAMMY_DECISIONS = "off";
  assert.equal(await ask(), undefined);
  assert.equal(mock.mock.callCount(), 1);
  delete process.env.SAMMY_DECISIONS;
  mock.mock.mockImplementationOnce(async () => new Response(null, { status: 429 }));
  assert.equal(await ask(), undefined);
  assert.equal(await ask(), undefined);
  assert.equal(mock.mock.callCount(), 2);
});

test("a single checked quantity is optional and cannot overrule the admitted alert text", () => {
  for (const [text, value] of [
    ["Give me two minutes", 120],
    ["45-second countdown", 45],
    ["ONE HOUR", 3600],
    ["ninety seconds", 90],
    ["How about a 12 minute timer?", 720],
    ["24 hours", 86400],
  ] as const)
    assert.equal(timerQuantity(text), value, text);
  for (const text of [
    "ninety",
    "30 minutes or maybe 20",
    "one hour five minutes",
    "two and a half minutes",
    "10.5 minutes",
    "twenty-five minutes",
    "1/2 hour",
    "100 hours",
    "half of five minutes",
    "an hour",
    "one hundred and one minutes",
    "zero hours",
    "a 1:30 timer",
    "a five minute timer, wait, actually make that ten",
    "-1 hour",
    "3min",
    "1,000 seconds",
    "a 12 minute one",
  ])
    assert.equal(timerQuantity(text), undefined, text);
  const s: TurnState = { text: "Count down for ninety seconds.", channel: "call" };
  const direct = interpretTurn(s, choices(s, "timer")).plan;
  assert.deepEqual(direct, { kind: "timer", seconds: 90 });
  for (const changed of [
    { followUp: "Which length?" },
    { round: "ready" as const },
    { activeAlerts: ["timer" as const] },
    { queued: "Start a timer" },
  ])
    assert.equal(intentQuestions({ ...s, ...changed })[0].options.timer, undefined);
  const enabled = {
    voice: true,
    question: s.text,
    chatTools: { device_alert: "enabled" },
  } as unknown as Parameters<typeof resolvedAlert>[0];
  assert.deepEqual(resolvedAlert(enabled, direct), {
    kind: "device_alert",
    operation: "set",
    target: "timer",
    seconds: 90,
  });
  for (const change of [{ voice: false }, { chatTools: {} }, { question: "Count down for ninety minutes." }])
    assert.equal(resolvedAlert({ ...enabled, ...change }, direct), undefined);
  const reply: TurnState = {
    text: "For two minutes!",
    channel: "call",
    timerPrompt: true,
    followUp: "I want a timer.",
    previous: "How long?",
  };
  assert.deepEqual(interpretTurn(reply, choices(reply, "timer")).plan, {
    kind: "timer",
    seconds: 120,
    durationReply: true,
  });
  assert.equal(intentQuestions({ ...reply, timerPrompt: false })[0].options.timer, undefined);
});
