import assert from "node:assert/strict";
import test from "node:test";
import { DeviceWrite, SupersededDeviceWrite } from "../lib/device-write";
import { approved, callHistory, type TranscriptLine } from "./call-history";
import { currentRequest, queueDecisions, queueSnapshot, resolveQueueEdit } from "./call-queue";
import {
  checkDelayMs,
  followUpDelayMs,
  microphoneDelayMs,
  quietWindow,
  transcriptBoundary,
  watchdogAction,
} from "./call-timing";

test("a late word belongs to the caller until new microphone speech or the end of the tail", () => {
  const line = { speaker: "user" as const, text: "Please save", endMs: 1000, replyStartedAt: 5000 };
  const other = { id: "reply", endMs: 1500 };
  const delta = {
    start: 2000,
    length: 4,
    words: true,
    activeGame: false,
    writing: false,
    playing: true,
    hasClassifier: true,
    lastCallerAudio: 5000,
  };
  assert.equal(transcriptBoundary(line, other, delta), "append");
  assert.equal(transcriptBoundary(line, other, { ...delta, lastCallerAudio: 5001 }), "next");
  assert.equal(transcriptBoundary(line, other, { ...delta, start: 2001 }), "next");
  assert.equal(transcriptBoundary(line, other, { ...delta, start: 2001, words: false }), "append");
  assert.equal(transcriptBoundary(line, other, { ...delta, start: 4001, words: false }), "next");
  assert.equal(transcriptBoundary(line, other, { ...delta, length: 5500 }), "next");
});

test("a prompt is amendable only until heard or already completed", () => {
  const line = { speaker: "user" as const, text: "Play the", endMs: 1000, routed: true };
  const delta = {
    start: 1100,
    length: 5,
    words: true,
    activeGame: true,
    writing: false,
    playing: false,
    hasClassifier: true,
    lastCallerAudio: 0,
  };
  const ready = { ...line, prompt: { state: "ready" as const } };
  assert.equal(transcriptBoundary(ready, undefined, delta), "amend");
  assert.equal(transcriptBoundary({ ...ready, completesPrompt: true }, undefined, delta), "next");
  assert.equal(transcriptBoundary({ ...line, prompt: { state: "heard" } }, undefined, delta), "next");
  assert.equal(transcriptBoundary(line, undefined, { ...delta, activeGame: false }), "append");
  assert.equal(transcriptBoundary(line, undefined, { ...delta, activeGame: false, writing: true }), "next");
});

test("the caller's last voiced frame extends settlement but never shortens a pending edit", () => {
  assert.equal(checkDelayMs(2000, 0, false), 100);
  assert.equal(checkDelayMs(2000, 1900, false), 400);
  assert.equal(checkDelayMs(2000, 1200, false), 100);
  assert.equal(checkDelayMs(2000, 1200, true), 500);
  assert.equal(microphoneDelayMs(2500, 2080, 2000), 0);
  assert.equal(microphoneDelayMs(2500, 2081, 2000), 981);
  assert.equal(microphoneDelayMs(3481, 2081, 2000), 0);
  assert.equal(followUpDelayMs(4500, 4100, 2000), 1000);
});

test("a quiet deadline requires a full second of frames and no later speech", () => {
  const tail = { since: 1000, bytes: 640, voices: 2 };
  const media = { inputBytes: 32640, nonquietInputFrames: 2 };
  assert.equal(quietWindow(2099, 0, tail, media).ready, false);
  assert.equal(quietWindow(2100, 0, tail, { ...media, inputBytes: 32638 }).ready, false);
  assert.equal(quietWindow(2100, 0, tail, media).ready, true);
  assert.equal(quietWindow(2100, 2000, tail, media).remainingMs, 1300);
  assert.equal(quietWindow(3400, 2000, tail, { ...media, nonquietInputFrames: 3 }).ready, false);
});

test("quiet hours drain the active phrase before teardown, with hard bounds for stalled calls", () => {
  const state = {
    started: 0,
    closingAt: 5000,
    farewell: false,
    lastReplyAudio: 6000,
    lastSpeech: 0,
    startedWork: 0,
    playing: true,
    busy: true,
    pending: false,
  };
  assert.equal(watchdogAction(10500, state), undefined);
  assert.equal(watchdogAction(10501, state), "drain");
  assert.equal(watchdogAction(10501, { ...state, playing: false }), undefined);
  assert.equal(watchdogAction(10501, { ...state, playing: false, busy: false }), "quiet_hours");
  assert.equal(watchdogAction(36001, { ...state, playing: false }), "quiet_hours");
  const active = { ...state, closingAt: 0, playing: false, busy: false };
  assert.equal(watchdogAction(60_000, active), "call_timeout");
  assert.equal(watchdogAction(60_000, { ...active, pending: true }), undefined);
  assert.equal(watchdogAction(125_000, { ...active, pending: true }), "call_timeout");
  assert.equal(watchdogAction(900_000, { ...active, farewell: true }), "ended");
});

const requests = [
  { segment: { id: "timer" }, request: "Set a three minute timer." },
  { segment: { id: "note" }, request: "Save a note." },
];

test("a claimed write stays visible for repeats and cannot be withdrawn by an edit", async () => {
  const write = new DeviceWrite();
  await write.claim();
  const { queued, inFlight } = queueSnapshot(requests, true, write.pause());
  assert.deepEqual(
    inFlight.map((item) => item.id),
    ["timer", "note"],
  );
  assert.deepEqual(
    queued.map((item) => item.id),
    ["note"],
  );
  assert.deepEqual(
    queueDecisions({ queued }, false, true).map(({ item }) => item.id),
    ["note"],
  );
  assert.equal(write.withdrawn, false);
});

test("an older withdrawal releases only the intended hold and leaves the newer request queued", async () => {
  const write = new DeviceWrite();
  const { queued } = queueSnapshot(requests, true, write.pause());
  const result = resolveQueueEdit(
    { plan: { kind: "withdraw" }, edit: "withdraw", pendingIndex: 1 },
    queued[0],
    queued,
    true,
    false,
  );
  assert.equal(result.target?.id, "timer");
  const decisions = queueDecisions({ queued, keepUnchanged: true, edit: result.target }, true, true);
  assert.deepEqual(
    decisions.map(({ item, decision }) => [item.id, decision]),
    [
      ["note", "keep"],
      ["timer", "withdraw"],
    ],
  );
  for (const { item, decision } of decisions) item.resume?.(decision);
  await assert.rejects(write.claim(), SupersededDeviceWrite);
});

test("missing, contradictory and stale edits all withdraw disputed work", () => {
  const { queued } = queueSnapshot(requests, false);
  const keep = { plan: { kind: "talk" }, edit: "keep" } as const;
  for (const result of [
    resolveQueueEdit(undefined, queued[0], queued, true, false),
    resolveQueueEdit({ plan: { kind: "withdraw" }, edit: "keep" }, queued[0], queued, true, false),
    resolveQueueEdit({ ...keep, pendingIndex: 10 }, queued[0], queued, true, false),
    resolveQueueEdit(keep, queued[0], queued, false, false),
    resolveQueueEdit(keep, queued[0], queued.slice(1), true, false),
  ]) {
    assert.deepEqual(result.intent, {
      plan: { kind: "clarify", reason: "replacement" },
      edit: "withdraw",
      pendingIndex: "all",
    });
  }
  assert.deepEqual(
    queueDecisions({ queued, keepUnchanged: true }, false, true).map((item) => item.decision),
    ["withdraw", "withdraw"],
  );
});

test("an explicit repeat reuses the receipt and a new caller segment cannot inherit it", () => {
  const request = { id: "original", text: "Set a timer." };
  assert.equal(currentRequest(undefined, request, request.text, false), false);
  assert.equal(currentRequest(undefined, request, request.text, true), true);
  assert.equal(currentRequest(request, request, "set a timer", false), true);
  assert.equal(currentRequest({ ...request }, request, request.text, false), false);
  assert.equal(
    currentRequest({ ...request, repeatOf: { id: request.id } }, request, request.text, false),
    true,
  );
});

test("a failed streamed insert does not strand the following completion", async () => {
  const trace: string[] = [];
  const history = callHistory(Buffer.alloc(32), "call", async (_hash, _call, id, speaker, text, state) => {
    trace.push([id, speaker, state, text].join(" "));
    if (state === "streaming") throw new Error("transient insert failure");
  });
  const line: TranscriptLine = { id: "line", speaker: "user", text: "Hello there", writes: Promise.resolve() };
  const first = history.persist(line, "Hello", "streaming");
  const last = history.finish(line, false);
  await assert.rejects(first, /transient/);
  await last;
  assert.deepEqual(trace, ["line user streaming Hello", "line user complete Hello there"]);
  assert.equal(approved(line), false);
});
