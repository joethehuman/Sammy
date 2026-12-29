import assert from "node:assert/strict";
import test from "node:test";
import { sampleCall, suitableCallTitle, type Excerpt } from "./call-title";

const member = (text: string): Excerpt => ({ role: "user", text });
const response = (text: string): Excerpt => ({ role: "assistant", text });

test("the sample skips idle chat and includes meaningful member speech even between long explanations", () => {
  const idle = ["Hey Sammy!", "Okay.", "Thanks!", "Bye, Sammy.", "Good night!"];
  assert.deepEqual(sampleCall([...idle.map(member), response("What would you like to discuss?")]), []);
  const lines = Array.from({ length: 60 }, (_, i) => response("Constellation " + i));
  lines[33] = member("¿Por qué hay constelaciones?");
  const sample = sampleCall(lines);
  assert.equal(sample.length, 12);
  assert.deepEqual(sample[0], lines[0]);
  assert.deepEqual(sample.at(-1), lines.at(-1));
  assert.ok(sample.some((row) => row.text === lines[33].text));
});

test("member language, subjects and multilingual word boundaries survive validation", () => {
  for (const [question, title] of [
    ["¿Cómo son los anillos de Saturno?", "Los anillos de Saturno"],
    ["なぜ土星には輪があるの？", "土星の輪"],
    ["Comment se forment les arcs-en-ciel ?", "Les arcs-en-ciel"],
    ["Can you tell me why Saturn has rings?", "Why Saturn Has Rings"],
  ])
    assert.ok(suitableCallTitle(title, [member(question)], []), title);
});

test("a title needs topical support and must not introduce someone or reveal the secret", () => {
  const conversation = [member("Why does Saturn have rings?"), response("Ice and dust orbit Saturn.")];
  for (const draft of [
    "Why Riley Visits Saturn",
    "Saturn and the Secret Password",
    "Sammy talks about you",
    "A nice conversation",
    "Mobile 555-0112",
    "Saturn for Casey",
    "Riley’s Saturn",
    "Sammy and Saturn with Taylor",
  ]) {
    assert.equal(suitableCallTitle(draft, conversation, ["Riley"]), false, draft);
  }
  const game = [
    member("Let's play Twenty Questions."),
    response("Is it an animal?"),
    member("It was a dolphin!"),
  ];
  assert.ok(suitableCallTitle("Twenty Questions", game, []));
  for (const draft of [
    "Dolphin Guess",
    "Twenty Questions · Dolphin",
    "Twenty Questions · Ocean Animals",
    "Twenty Questions · You Won",
  ])
    assert.equal(suitableCallTitle(draft, game, []), false, draft);
});

test("a mid-call game still protects its answer when the long-call sample is thinned", () => {
  const lines = Array.from({ length: 65 }, (_, i) => response("The constellations in autumn " + i));
  lines[0] = member("What are the constellations?");
  lines[31] = member("Let's play Twenty Questions with ocean animals.");
  lines[64] = member("It was the bottlenose dolphin!");
  const sample = sampleCall(lines);
  assert.equal(sample.length, 12);
  assert.equal(suitableCallTitle("Bottlenose Dolphin", sample, []), false);
  assert.ok(suitableCallTitle("Twenty Questions · Ocean Animals", sample, []));
  assert.deepEqual([sample[0], sample.at(-1)], [lines[0], lines[64]]);
});
