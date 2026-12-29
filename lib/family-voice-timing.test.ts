import assert from "node:assert/strict";
import test from "node:test";
import { familyVoiceTiming } from "./family-voice-timing";

test("voice boundaries use one monotonic origin even when review and rendition overlap the decision", () => {
  assert.deepEqual(
    familyVoiceTiming(1000, {
      transcriptAt: 1100,
      decisionAt: 1650,
      reviewAt: 1550,
      rendition: { requestedAt: 1400, firstPcmAt: 1600, verifiedAt: 1700 },
    }),
    {
      commitToTranscriptMs: 100,
      commitToDecisionMs: 650,
      commitToReviewMs: 550,
      commitToSpeechRequestMs: 400,
      commitToUpstreamPcmMs: 600,
      commitToVerifiedRenditionMs: 700,
    },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(familyVoiceTiming(2000, { transcriptAt: 2100 }))), {
    commitToTranscriptMs: 100,
  });
});
