import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { SpokenDraft, RevisedSpeech } from "./spoken-draft";

test("a continuation closes the action gate until the complete request is available", async () => {
  const request = new SpokenDraft("Set a five-minute timer.");
  const signal = new AbortController().signal;
  request.listening(true);
  const oldDecision = request.accept(request.question, signal);
  await tick();
  assert.equal(request.sealed, false);
  request.append("Actually, ten minutes.");
  request.listening(false);
  await assert.rejects(oldDecision, RevisedSpeech);
  await request.accept(request.question, signal);
  assert.equal(request.sealed, true);
});
