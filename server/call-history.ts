import type { saveDeviceSpeech } from "../lib/device-conversation";
import type { RollingReplyReview } from "../lib/rolling-reply-review";
import type { ReceiptKey } from "./call-queue";
import type { Speaker } from "./sammy-live-provider";

type Save = Parameters<typeof saveDeviceSpeech>;

export type TranscriptLine = {
  id: string;
  speaker: Speaker;
  text: string;
  receiptFor?: ReceiptKey;
  writes: Promise<void>;
  review?: RollingReplyReview;
  approved?: string;
};

// Playback does not wait on this chain. A database failure while streaming
// still permits a final save or withdrawal for the same line.
export function callHistory(hash: Save[0], callId: string, save: typeof saveDeviceSpeech) {
  function persist(line: TranscriptLine, text: string, state: Save[5], review?: Save[6], approved = false) {
    const write = () =>
      save(hash, callId, line.id, line.speaker, text, state, review, line.receiptFor, approved);
    line.writes = line.writes.then(write, write);
    return line.writes;
  }

  async function finish(line: TranscriptLine, interrupted: boolean) {
    const text = line.text;
    // The final approval is provisional until every overlapping prefix has
    // settled. A local receipt has no streamed deltas, so publish it when
    // the final review starts to preserve order with the next caller line.
    const verdict = line.review && (await line.review.finish(text, !line.review.started));
    if (verdict === "declined") return; // The withdrawal callback owns the tombstone.
    const approved = verdict === "allowed" && !interrupted;
    await persist(line, text, interrupted ? "interrupted" : "complete", undefined, approved);
    if (approved) line.approved = text;
  }

  return { persist, finish };
}

export function approved(line?: TranscriptLine) {
  return !!line && line.approved === line.text;
}
