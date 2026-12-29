import assert from "node:assert/strict";
import test from "node:test";
import {
  extractMemory,
  extractionInstructions,
  memoryEvidence,
  memoryReviewInstructions,
  parseChanges,
  parseMemoryReview,
  type MemoryInput,
} from "./automatic-memory";
import { parsePrimaryAction } from "./primary-action";
import { deviceContextChange } from "./device-thread-context";
import { modelJobs, selectedModel } from "./household-models";

const input: MemoryInput = {
  request: null,
  facts: [],
  messages: [
    { kind: "turn", id: "a", body: "My cat came home.", fresh: false },
    { kind: "speech", id: "b", body: "Her name is Ivy.", fresh: true },
  ],
};
const fact = {
  operation: "add",
  text: "My cat is called Ivy.",
  terms: "pet cat Ivy",
  topic: "people",
  evidence: [
    { message: 1, quote: "My cat" },
    { message: 2, quote: "Her name is Ivy" },
  ],
};
test("no automatic proposal in the answering contract and no automatic action", () => {
  for (const invalid of [
    { kind: "say", text: "Welcome back!", automaticMemory: fact.text },
    { kind: "memory", text: fact.text, source: "automatic" },
    { kind: "memory" },
    { kind: "memory", operation: "remove" },
  ])
    assert.ok("problem" in parsePrimaryAction(JSON.stringify(invalid)));
  assert.deepEqual(parsePrimaryAction('{"kind":"memory","operation":"save"}'), {
    decision: { kind: "memory", operation: "save" },
  });
  for (const name of ["memory", "memoryReview"] as const) {
    assert.ok(modelJobs[name].options.every((option) => !option.startsWith("direct:")));
    assert.equal(selectedModel({ [name]: "direct:gpt-6.1-terra" }, name), undefined);
  }
});

test("claims need exact, current, bounded evidence and cannot target another record", () => {
  const [change] = parseChanges({ changes: [fact, fact] }, input);
  assert.deepEqual(memoryEvidence(change, input), [
    { kind: "turn", id: "a" },
    { kind: "speech", id: "b" },
  ]);
  for (const invalid of [
    { operation: "remove" },
    { operation: "replace", target: 1 },
    { topic: "invented" },
    { text: " " },
    { terms: "x".repeat(170) },
    { evidence: [] },
    { evidence: [fact.evidence[0]] },
    { evidence: [{ message: 2, quote: "Ives" }] },
    { evidence: [{ message: 3, quote: "Ivy" }] },
    { evidence: [{ message: 2, quote: "" }] },
  ])
    assert.deepEqual(parseChanges({ changes: [{ ...fact, ...invalid }] }, input), []);
  assert.throws(() => parseChanges({ changes: Array(8).fill(fact) }, input));
  assert.throws(() => parseChanges({}, input));
});
test("a repeated save can only reinforce one exact record, respecting its version and spelling", () => {
  const saved = {
    id: "old",
    source: "automatic" as const,
    version: 2,
    topic: "people" as const,
    text: fact.text,
  };
  const again: MemoryInput = {
    ...input,
    facts: [saved],
    request: { operation: "save", target: "old", version: 2 },
  };
  const raw = { changes: [{ ...fact, text: fact.text.toLowerCase() }] };
  const [repeat] = parseChanges(raw, again);
  assert.equal(repeat.operation, "reinforce");
  assert.equal(repeat.text, fact.text);
  assert.equal(repeat.target, saved);
  assert.deepEqual(parseChanges(raw, { ...again, facts: [saved, { ...saved, id: "other" }] }), []);
  assert.deepEqual(parseChanges(raw, { ...again, facts: [{ ...saved, version: 3 }] }), []);
  assert.deepEqual(parseChanges(raw, { ...again, facts: [{ ...saved, topic: "help" }] }), []);
});
test("automatic suggestions cannot replace edited facts or authorize a removal", () => {
  const prior = {
    ...input,
    facts: [
      { id: "old", text: "My cat is Ives.", source: "edited" as const, version: 2, topic: "people" as const },
    ],
  };
  for (const operation of ["replace", "remove"]) {
    const raw = {
      changes: [
        { ...fact, operation, target: 1, ...(operation === "remove" && { text: prior.facts[0].text }) },
      ],
    };
    assert.deepEqual(parseChanges(raw, prior), []);
    const request = {
      operation: operation === "replace" ? ("save" as const) : ("remove" as const),
      target: "old",
      version: 2,
    };
    assert.deepEqual(parseChanges(raw, { ...prior, request: { ...request, version: 1 } }), []);
    assert.equal(parseChanges(raw, { ...prior, request }).length, 1);
  }
});
test("memory corrections and late receipts update the call without hanging up", () => {
  const start = JSON.stringify({
    savedFactCount: 1,
    facts: [{ id: "old", text: "Earlier fact" }],
    history: [{ id: "m", question: "Please save.", pending: true, answer: "Checking." }],
  });
  const end = JSON.stringify({ facts: [], history: [{ id: "m", question: "Please save.", answer: "Saved." }] });
  const change = deviceContextChange(start, end);
  assert.equal(change.reset, false);
  const hints = change.updates!.join(" ");
  assert.match(hints, /"savedFactCount":0/);
  assert.match(hints, /removedMemory/);
  assert.match(hints, /Saved\./);
  assert.doesNotMatch(hints, /Earlier fact/);
  assert.equal(deviceContextChange(start, JSON.stringify({})).reset, true);
});
test("a long correction replaces by ID without giving Live an incomplete claim", () => {
  const before = JSON.stringify({ facts: [{ id: "pet", text: "My cat is called Jet." }] });
  const after = JSON.stringify({
    facts: [{ id: "pet", text: "I have a cat " + "🐈".repeat(110) + " in my story only." }],
    history: [{ id: "turn", question: "Change it", answer: "Declined.", memoryReceipt: true }],
  });
  const change = deviceContextChange(before, after);
  assert.equal(change.reset, false);
  const records = change.updates!.flatMap((s) => {
    assert.ok(Buffer.byteLength(s) <= 450);
    return s
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
  });
  assert.deepEqual(
    records.find((r) => r.id === "pet"),
    { group: "facts", id: "pet", lookupRequired: true },
  );
  assert.equal(records.find((r) => r.id === "turn").answer, "Declined.");
});
test("removing a specific fact uses its stored ID, text and version and requires a fresh request", async () => {
  const saved = {
    id: "one",
    text: "My cat is Ivy.",
    version: 2,
    source: "automatic" as const,
    topic: "people" as const,
  };
  const change: MemoryInput = {
    messages: [{ id: "new", body: "Take Ivy out of memory.", kind: "turn", fresh: true }],
    facts: [saved],
    request: { operation: "remove", target: "one", version: 2 },
  };
  const proposal = async (i: MemoryInput) =>
    parseChanges(await extractMemory("", "", i, new AbortController().signal), i);
  const [remove] = await proposal(change);
  assert.equal(remove.target, saved);
  assert.equal(remove.operation, "remove");
  assert.deepEqual(await proposal({ ...change, facts: [{ ...saved, version: 3 }] }), []);
  assert.deepEqual(await proposal({ ...change, messages: [] }), []);
  assert.deepEqual(parseMemoryReview({ approved: [1] }, [remove]), [remove]);
});

test("an ordinary fact needs both approvals and a reading level never establishes age", () => {
  for (const instruction of [extractionInstructions, memoryReviewInstructions]) {
    assert.match(instruction, /pronouns, age, age range and birthday belong in profile settings/);
    assert.match(instruction, /reading level or audience is never the member's age/);
  }
  const [pet] = parseChanges({ changes: [fact] }, input);
  const incorrect = { ...pet, text: "I am seven." };
  const changes = [incorrect, pet];
  assert.deepEqual(parseMemoryReview({ approved: [1, 2] }, changes), []);
  assert.deepEqual(parseMemoryReview({ approved: [1, 2], profileIndependent: [2] }, changes), [pet]);
  assert.deepEqual(parseMemoryReview({ approved: [1], profileIndependent: [2] }, changes), []);
  assert.deepEqual(parseMemoryReview({ approved: [1, 2], profileIndependent: [2, 3] }, changes), []);
});
