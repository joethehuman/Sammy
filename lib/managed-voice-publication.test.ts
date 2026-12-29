import assert from "node:assert/strict";
import test from "node:test";
import { familyReviewUnavailable } from "./family-publication";
import { mediaReceipts } from "./media-status";
import { printableRecipeFooter } from "./family-recipe";
import { publishedVoiceAnswer, spokenProjectReceipt, voiceReplyMatches } from "./voice-turn";
import { synthesizeVoice } from "./voice-speech";
import { randomUUID } from "node:crypto";

test("a legacy attempt replayed after switching to managed mode uses the approved words", () => {
  const old = "A previously unreviewed reply";
  assert.equal(publishedVoiceAnswer("managed", old, null), familyReviewUnavailable);
  assert.equal(
    publishedVoiceAnswer("managed", old, "Reply hidden by family controls."),
    "Reply hidden by family controls.",
  );
  assert.equal(publishedVoiceAnswer("managed", null, null), undefined);
  assert.equal(publishedVoiceAnswer("terra", old, null), old);
});

test("signed-in voice attempts release only audio for the current reply, voice, speed and mode", () => {
  const recorded = { text: "Ready.", voice: "balanced" as const, speed: 100, mode: "managed" as const };
  const live = { ...recorded, answer: recorded.text, status: 200 };
  assert.equal(voiceReplyMatches(live, recorded), true);
  for (const update of [
    { answer: "It changed." },
    { voice: "feminine" as const },
    { speed: 110 },
    { mode: "terra" as const },
    { status: 410 },
  ])
    assert.equal(voiceReplyMatches({ ...live, ...update }, recorded), false);
});

test("cached PCM cannot replay an obsolete answer after the same attempt changes", async () => {
  const attempt = { id: randomUUID(), deadline: new Date(Date.now() + 10_000) };
  const initial = synthesizeVoice(
    "Ready.",
    "balanced",
    attempt,
    "fixture",
    100,
    "managed",
    Buffer.from([1, 2]),
  );
  const replacement = synthesizeVoice(
    "The project stopped.",
    "balanced",
    attempt,
    "fixture",
    100,
    "managed",
    Buffer.from([3, 4]),
  );
  const repeated = synthesizeVoice("The project stopped.", "balanced", attempt, "fixture", 100, "managed");
  assert.deepEqual(await initial.pcm, Buffer.from([1, 2]));
  assert.deepEqual(await replacement.pcm, Buffer.from([3, 4]));
  assert.deepEqual(await repeated.pcm, Buffer.from([3, 4]));
  assert.equal(replacement.cache, "miss");
  assert.equal(repeated.cache, "coalesced");
});

test("only a committed, approved handoff gets the fixed spoken receipt", () => {
  const handoff = "I’m working on that in “Birds”. You can keep talking to me here.";
  const queued = { project: { stage: "queued" } } as const;
  assert.equal(publishedVoiceAnswer("managed", handoff, handoff, queued), spokenProjectReceipt);
  const steering = "I added your instruction to “Birds”.";
  assert.equal(publishedVoiceAnswer("managed", steering, steering), steering);
  assert.equal(publishedVoiceAnswer("managed", handoff, handoff), handoff);
  assert.equal(publishedVoiceAnswer("managed", handoff, null, queued), familyReviewUnavailable);
  assert.equal(
    publishedVoiceAnswer("managed", handoff, "The project stopped.", queued),
    "The project stopped.",
  );
  assert.equal(publishedVoiceAnswer("terra", handoff, handoff, queued), handoff);
  const said = (stage: import("./project-status").ProjectStatus["stage"]) =>
    publishedVoiceAnswer("managed", handoff, handoff, { project: { stage } })!;
  assert.equal(said("cancelled"), "Work on that project stopped.");
  assert.match(said("waiting"), /waiting for your answer/);
  assert.match(said("approval"), /Google request for approval/);
  assert.match(said("expired"), /out of time/);
  assert.match(said("approval_expired"), /Google request.*expired/);
  assert.match(said("review"), /checking/);
  assert.match(said("reply"), /My reply/);
  assert.match(said("unconfirmed"), /can’t confirm/);
});

test("direct file status keeps reviewed replacements and the separate recipe receipt", () => {
  const work = { media: { kind: "pdf", status: "failed", failure: "review" } } as const;
  const original = mediaReceipts.pdf;
  assert.equal(publishedVoiceAnswer("managed", original, "Reply removed.", work), "Reply removed.");
  assert.equal(publishedVoiceAnswer("managed", original, null, work), familyReviewUnavailable);
  assert.equal(publishedVoiceAnswer("managed", original, original), original);
  const recipe = "Soup\n\nSteps\n1. Warm the stock.\n\n" + printableRecipeFooter;
  const response = publishedVoiceAnswer("managed", recipe, recipe, work)!;
  assert.match(response, /saved Soup as a note.*Warm the stock.*couldn’t finish your PDF/);
  assert.doesNotMatch(response, /being prepared/);
});

test("repeated project acknowledgments reuse only verified PCM for the selected profile, voice and speed", async () => {
  const { renderProjectReceipt } = await import("../server/twenty-questions-voice");
  const settings = { profile: randomUUID(), mode: "managed" as const, voice: "balanced" as const, speed: 100 };
  let calls = 0;
  const render = async (text: string) => {
    assert.equal(text, spokenProjectReceipt);
    return Buffer.from([++calls, 0]);
  };
  const signal = new AbortController().signal;
  const first = await renderProjectReceipt(settings, signal, render);
  assert.equal(await renderProjectReceipt(settings, signal, render), first);
  assert.equal(calls, 1);
  for (const change of [{ voice: "feminine" as const }, { speed: 110 }, { profile: randomUUID() }])
    assert.notEqual(await renderProjectReceipt({ ...settings, ...change }, signal, render), first);
  await assert.rejects(renderProjectReceipt(settings, AbortSignal.abort(), render), { name: "AbortError" });
  assert.equal(calls, 4);
});
