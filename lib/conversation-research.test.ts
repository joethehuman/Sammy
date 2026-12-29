import assert from "node:assert/strict";
import test from "node:test";
import { ConversationResearch } from "./conversation-research";

test("research can continue past two useful calls and retains results when a lookup repeats", () => {
  const work = new ConversationResearch();
  for (const city of ["Madrid", "Porto", "Rome"]) {
    assert.equal(work.attempt({ kind: "weather", city }), true);
    work.observations.push({ city });
    assert.equal(work.finish, false);
  }
  assert.equal(work.attempt({ city: "Madrid", kind: "weather" }), false);
  assert.equal(work.finish, true);
  assert.equal(work.observations.length, 3);
});

test("a slow successful lookup still gets an answer turn", (t) => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const work = new ConversationResearch();
  now += 13000;
  assert.equal(work.finish, false);
  work.observations.push({ sources: ["museum opening hours"] });
  assert.equal(work.finish, true);
});
