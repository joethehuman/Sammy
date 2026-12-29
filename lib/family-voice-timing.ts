export type SpeechRenditionMarks = {
  requestedAt: number;
  firstPcmAt: number;
  verifiedAt: number;
};

export type FamilyVoiceMarks = {
  transcriptAt?: number;
  decisionAt?: number;
  reviewAt?: number;
  rendition?: SpeechRenditionMarks;
};

export function familyVoiceTiming(commitAt: number, marks: FamilyVoiceMarks) {
  const sinceCommit = (at: number | undefined) => (at === undefined ? undefined : Math.round(at - commitAt));
  return {
    commitToTranscriptMs: sinceCommit(marks.transcriptAt),
    commitToDecisionMs: sinceCommit(marks.decisionAt),
    commitToReviewMs: sinceCommit(marks.reviewAt),
    commitToSpeechRequestMs: sinceCommit(marks.rendition?.requestedAt),
    commitToUpstreamPcmMs: sinceCommit(marks.rendition?.firstPcmAt),
    commitToVerifiedRenditionMs: sinceCommit(marks.rendition?.verifiedAt),
  };
}
