// Provider transcript offsets and the local wall clock are different timelines.
// Use start/end only for segment boundaries. All deadlines use the injected now.
export const segmentGapMs = 3000;
export const followUpMs = 20_000;
export const settleMs = 500;
export const inputTailMs = 1000;
const coalesceMs = 100;
const micTailMs = 1400;

type Line = {
  speaker: "user" | "assistant";
  text: string;
  endMs: number;
  answering?: string;
  sounded?: boolean;
  routed?: boolean;
  localReply?: boolean;
  earlyReply?: boolean;
  responding?: boolean;
  replyStartedAt?: number;
  completesPrompt?: boolean;
  prompt?: { state: "preparing" | "ready" | "heard" };
};

type Delta = {
  start: number;
  length: number;
  words: boolean;
  activeGame: boolean;
  writing: boolean;
  playing: boolean;
  hasClassifier: boolean;
  lastCallerAudio: number;
};

export function transcriptBoundary(
  current: Line,
  other: { id: string; endMs: number } | undefined,
  delta: Delta,
) {
  const gap = delta.start - current.endMs;
  if (current.text.length + delta.length > 5500 || gap > segmentGapMs) return "next";
  if (!delta.words) return "append";

  // The provider may timestamp a delayed caller word after the start of
  // its answer. Keep a negation or a title fragment with the original turn.
  const trailingInput =
    current.speaker === "user" &&
    !current.routed &&
    (delta.playing || current.earlyReply || (delta.hasClassifier && current.responding && !current.sounded)) &&
    delta.lastCallerAudio <= (current.replyStartedAt ?? 0) &&
    gap <= inputTailMs;
  if (
    !trailingInput &&
    other &&
    current.answering !== other.id &&
    other.endMs > current.endMs &&
    delta.start >= other.endMs &&
    (gap >= 450 || current.sounded)
  )
    return "next";

  // A suppressed acknowledgement has no assistant line to mark the next
  // turn. An unheard question is still amendable under its original ID.
  const afterAction = (current.routed || current.localReply) && (gap >= 450 || current.prompt || delta.writing);
  if (afterAction && current.prompt && current.prompt.state !== "heard" && !current.completesPrompt)
    return "amend";
  return delta.activeGame || afterAction ? "next" : "append";
}

export function checkDelayMs(received: number, lastCallerAudio: number, queued: boolean) {
  if (queued) return settleMs;
  if (!lastCallerAudio) return coalesceMs;
  return Math.max(coalesceMs, settleMs - (received - lastCallerAudio));
}

// Speech beyond the transcript clock needs time to catch up. Each new delta
// replaces this deadline. Never use a provider handoff as evidence of silence.
export function microphoneDelayMs(now: number, lastCallerAudio: number, changedAt: number) {
  if (lastCallerAudio <= changedAt + 80) return 0;
  return Math.max(0, lastCallerAudio + micTailMs - now);
}

export function followUpDelayMs(now: number, lastCallerAudio: number, changedAt: number) {
  return Math.max(changedAt + segmentGapMs, lastCallerAudio + micTailMs) - now;
}

export type QuietTail = { since: number; bytes: number; voices: number };

// A timer or silent handoff needs actual quiet PCM. A network pause can
// consume the deadline without supplying any evidence that speech ended.
export function quietWindow(
  now: number,
  lastCallerAudio: number,
  tail: QuietTail,
  media: { inputBytes: number; nonquietInputFrames: number },
) {
  const continued = tail.voices !== media.nonquietInputFrames;
  const inputMs = (media.inputBytes - tail.bytes) / 32; // mono 16 kHz PCM16
  const remainingMs = Math.max(0, tail.since + inputTailMs + 100 - now, lastCallerAudio + micTailMs - now);
  return { remainingMs, inputMs, continued, ready: !remainingMs && !continued && inputMs >= inputTailMs };
}

type Watchdog = {
  started: number;
  closingAt: number;
  farewell: boolean;
  lastReplyAudio: number;
  lastSpeech: number;
  startedWork: number;
  playing: boolean;
  busy: boolean;
  pending: boolean;
};

// Choose at most one operation. The call owner handles playback and teardown.
export function watchdogAction(now: number, state: Watchdog) {
  const expired = now - state.started >= 15 * 60_000;
  if (state.farewell) return expired ? "ended" : undefined;
  if (state.closingAt) {
    const silent = now - Math.max(state.lastReplyAudio, state.closingAt);
    if (state.playing && silent > 4500) return "drain";
    const grace = state.lastReplyAudio >= state.closingAt ? 1400 : 4500;
    const drained = !state.busy && !state.pending && !state.playing && silent > grace;
    return expired || silent > 30_000 || drained ? "quiet_hours" : undefined;
  }
  // The foreground decision has its own 120 second deadline. Bound stalled
  // cleanup without retrying a write or expiring an actively speaking peer.
  const stalled = state.pending
    ? now - state.startedWork >= 125_000
    : !state.busy && now - state.lastSpeech >= 60_000;
  return expired || stalled ? "call_timeout" : undefined;
}
