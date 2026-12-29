import assert from "node:assert/strict";
import { readDecisions } from "../../lib/openai-decisions";
import { intentQuestions, interpretTurn } from "../../lib/handheld/turn-intent";
import { calls, label } from "./cases";
import { replay } from "./replay";

console.log("Offline call routing with fictional requests and scripted decisions");
for (const row of calls) {
  const choices = Object.entries({ action: row.action, ...(row.pending && { pending: row.pending }) }).map(
    ([name, choice]) => ({ type: "choice", name, choice, confidence: 1 }),
  );
  const answers = readDecisions(intentQuestions(row.state), choices);
  assert.ok(answers, "Choice unavailable in " + row.id);
  const intent = interpretTurn(row.state, answers);
  const { outcome } = await replay(row, intent);
  assert.equal(outcome, row.expected, row.id + " routed to " + outcome + " instead of " + row.expected);
  console.log("  OK  " + row.id + " · " + label(intent) + " → " + outcome);
}
console.log(calls.length + " call scenarios passed. No provider requests or device connections.");
