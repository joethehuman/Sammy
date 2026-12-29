import assert from "node:assert/strict";
import test from "node:test";
import { readStreamContent, sayPreview } from "./decision-stream";

test("a Responses decision needs one complete matching message and an intact terminal event", async () => {
  const text = '{"kind":"say","text":"All done."}';
  const message = {
    role: "assistant",
    type: "message",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
  const result = {
    id: "fixture",
    model: "sol",
    usage: { output_tokens: 10 },
    service_tier: "fast",
    status: "completed",
    output: [message],
  };
  const read = async (changes: object, terminal = "response.completed", delta = text) => {
    const events = [
      { type: "response.output_text.delta", delta: delta.slice(0, 6) },
      { type: "response.output_text.delta", delta: delta.slice(6) },
      ...(terminal ? [{ type: terminal, response: { ...result, ...changes } }] : []),
    ];
    const body = new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("")).body!;
    const usage: unknown[] = [];
    const answer = await readStreamContent(
      body,
      () => {},
      (...args) => usage.push(args),
      undefined,
      undefined,
      "responses",
    );
    assert.deepEqual(usage, terminal ? [[result.usage, result.id, result.model, result.service_tier]] : []);
    return answer;
  };
  assert.equal(await read({ output: [{ type: "reasoning" }, message] }), text);
  for (const change of [
    { status: "incomplete" },
    { error: { code: "limit" } },
    { output: [message, message] },
    { output: [{ ...message, role: "user" }] },
    { output: [{ ...message, status: "in_progress" }] },
    { output: [{ ...message, content: { 0: message.content[0], length: 1 } }] },
    { output: [{ ...message, content: [{ type: "refusal", text }] }] },
    { output: [{ type: "function_call" }, message] },
  ])
    assert.equal(await read(change), undefined);
  for (const end of ["", "response.failed", "response.incomplete"])
    assert.equal(await read({}, end), undefined);
  assert.equal(await read({}, "response.completed", text.slice(0, -1)), undefined);
});

test("web previews decode only display text across partial quotes, escapes and emoji", () => {
  const prefix = '{"kind":"say","text":"';
  assert.equal(sayPreview(prefix + "A wave\\"), "A wave");
  assert.equal(sayPreview(prefix + "A wave\\n\\ud83c"), "A wave\n");
  assert.equal(sayPreview(prefix + "A wave\\n\\ud83c\\udf0a"), "A wave\n🌊");
  assert.equal(sayPreview(prefix + 'Hello\\" Sammy\\"","query":"internal"}'), 'Hello" Sammy"');
  for (const kind of ["project", "note", "search", "memory", "recipe"]) {
    assert.equal(sayPreview(JSON.stringify({ kind, text: "private action input" })), undefined);
  }
  assert.equal(sayPreview(prefix + "x".repeat(6000))?.length, 6000);
  assert.equal(sayPreview(prefix + "x".repeat(6001)), undefined);
  assert.equal(sayPreview("  Ordinary prose"), "Ordinary prose");
  for (const structured of ["`", "``", "```json", "[", "   {"]) assert.equal(sayPreview(structured), undefined);
});
