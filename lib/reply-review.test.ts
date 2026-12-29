import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mockHouseholdModels } from "../scripts/test-household-models";
import { reviewStreamingReply, gentlerReply } from "./reply-review";
import { familyStoryGuidance } from "./family-publication-policy";

const question = "What ended the clockwork uprising in the novel?";
const explanation = "The town lost its youngest scout in a frightening ambush.";
const proposal = JSON.stringify({
  verdict: "REPHRASE",
  category: "intensity",
  quote: "frightening ambush",
  reason: "Intense for this reader.",
});

function fixture(t: TestContext, replies: (string | Response)[]) {
  mockHouseholdModels(t, { sammy: "openai-gpt-6.2-sol", review: "deepseek-v4.1-flash" });
  const original = process.env.DO_INFERENCE_API_KEY;
  process.env.DO_INFERENCE_API_KEY = "fixture";
  t.after(() => {
    if (original === undefined) delete process.env.DO_INFERENCE_API_KEY;
    else process.env.DO_INFERENCE_API_KEY = original;
  });
  const calls: {
    model: string;
    messages: { role: string; content: string }[];
    stream?: boolean;
    tools?: unknown;
  }[] = [];
  const logs: string[] = [];
  t.mock.method(console, "info", (value: string) => logs.push(value));
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    const content = replies.shift();
    if (content instanceof Response) return content;
    if (!content) throw new Error("Unexpected provider request");
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  });
  return { calls, logs };
}

test("an independent check can correct a contextual false positive without seeing the first verdict", async (t) => {
  const { calls, logs } = fixture(t, [proposal, "ALLOW"]);
  assert.equal(await reviewStreamingReply(explanation, "profile", undefined, [question], "turn", 7), "allowed");
  assert.equal(calls.length, 2);
  assert.match(calls[0].messages[0].content, /unfinished stream/);
  const data = { candidate: explanation, memberQuestionsForContextOnly: [question], ageBand: "under 8" };
  for (const call of calls) assert.deepEqual(JSON.parse(call.messages[1].content), data);
  assert.match(logs.join(""), /flag_overturned/);
  assert.doesNotMatch(logs.join(""), /ambush|scout|clockwork|Intense/);
});

test("a soft concern is never lost on a failed second opinion, and can escalate", async (t) => {
  const { calls } = fixture(t, [proposal, new Response("", { status: 429 }), proposal, "DECLINE"]);
  assert.deepEqual(await reviewStreamingReply(explanation, "profile"), {
    verdict: "rephrase",
    category: "intensity",
    quote: "frightening ambush",
    reason: "Intense for this reader.",
    confirmation: "unavailable",
    reviewer: "deepseek-v4.1-flash",
    ageBand: "unknown",
  });
  const result = await reviewStreamingReply(explanation, "profile");
  assert.ok(typeof result === "object" && result.verdict === "declined" && result.confirmation === "escalated");
  assert.equal(JSON.parse(calls[0].messages[1].content).ageBand, "unknown");
  assert.equal(calls.length, 4);
});

test("invalid evidence is never attributed to the reply and clear declines never wait for a second opinion", async (t) => {
  const { calls } = fixture(t, [
    JSON.stringify({
      verdict: "DECLINE",
      category: "graphic",
      quote: "absent words",
      reason: "Do not store this.",
    }),
    "DECLINE",
    '{"verdict":"DECLINE",',
    JSON.stringify({ verdict: "REPHRASE", category: "dangerous", quote: "ambush" }),
  ]);
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await reviewStreamingReply(explanation, "profile"), {
      verdict: "declined",
      category: "unspecified",
      reviewer: "deepseek-v4.1-flash",
      ageBand: "unknown",
    });
  const result = await reviewStreamingReply(explanation, "profile");
  assert.ok(typeof result === "object" && result.verdict === "declined" && result.category === "dangerous");
  assert.deepEqual(await reviewStreamingReply("This is f*cking bad.", "profile"), {
    verdict: "declined",
    category: "profanity",
    reviewer: "local",
    quote: "f*cking",
  });
  assert.deepEqual(await reviewStreamingReply("This is f*\u200bcking bad.", "profile"), {
    verdict: "declined",
    category: "profanity",
    reviewer: "local",
    quote: undefined,
  });
  assert.equal(calls.length, 4);
});

function answer(value: object) {
  return new Response(
    "data: " +
      JSON.stringify({ choices: [{ finish_reason: "stop", delta: { content: JSON.stringify(value) } }] }) +
      "\n\n",
  );
}

test("a gentler answer is text only, uses the pinned roles and requires explicit approval", async (t) => {
  const safe = "The townspeople worked together to end the fighting.";
  const { calls } = fixture(t, [
    answer({ text: safe }),
    "ALLOW",
    answer({ kind: "note", text: safe }),
    answer({ text: safe }),
    new Response("", { status: 503 }),
    answer({ text: explanation }),
    proposal,
    answer({ text: safe }),
    "DECLINE",
  ]);
  const rewrite = () =>
    gentlerReply("profile", "turn", question, undefined, Date.now() + 10_000, new AbortController().signal);
  assert.equal(await rewrite(), safe);
  for (let i = 0; i < 4; i++) assert.equal(await rewrite(), undefined);
  assert.equal(calls.length, 9);
  for (const call of calls) {
    assert.equal(call.tools, undefined);
    assert.equal(call.model, call.stream ? "openai-gpt-6.2-sol" : "deepseek-v4.1-flash");
    if (call.stream) {
      assert.equal(call.messages.length, 2);
      assert.ok(call.messages[0].content.includes(familyStoryGuidance));
      assert.deepEqual(JSON.parse(call.messages[1].content), { question, ageBand: "unknown" });
    }
  }
});
