import Link from "next/link";
import { ArrowLeft, BookOpen } from "lucide-react";
import { SettingsSection } from "../../../../components/ui/settings-section";
import { familySexualContentRule, familyStoryGuidance } from "../../../../lib/family-publication-policy";
import {
  streamReviewInstructions,
  verifyIntensity,
  rephraseInstructions,
  followerVersion,
  memberTranscriptPolicy,
  confirmMemberFlag,
  publicationInstructions,
  savedItemInstructions,
  visualSafetyInstructions,
  editCheck,
  projectSafetyInstructions,
  projectDecisionInstructions,
} from "../../../../lib/family-review-instructions";
import { memoryReviewInstructions } from "../../../../lib/automatic-memory";
import { householdAdminUrl, replyReviewUrl } from "../../../../lib/household-admin-url";

const sections = [
  ["Follower for chat and speech", streamReviewInstructions],
  ["Second check for distressing details", verifyIntensity],
  ["Writing a gentler answer", rephraseInstructions],
  ["Family guidance for writing and speaking", familyStoryGuidance, familySexualContentRule],
  ["Member messages and transcripts", memberTranscriptPolicy, confirmMemberFlag],
  ["Other text and older history", publicationInstructions],
  ["Saved items", savedItemInstructions(false, false)],
  ["Extra Saved items from a project", savedItemInstructions(false, true)],
  ["Gallery images", savedItemInstructions(true, false)],
  ["Photo and PDF edits", visualSafetyInstructions, editCheck.request, editCheck.image, editCheck.pdf],
  ["Project safety and decisions", projectSafetyInstructions, projectDecisionInstructions],
  ["Memory approval", memoryReviewInstructions],
];

export function ReviewInstructions({ profile, before }: { profile: string; before?: string }) {
  return (
    <>
      <div className="settings-title">
        <h1>Review instructions</h1>
        <Link className="inline-link" href={replyReviewUrl(profile, undefined, before)}>
          <ArrowLeft size={16} aria-hidden /> Review history
        </Link>
      </div>
      <SettingsSection title="Family rules" icon={<BookOpen />} className="reply-review">
        <p>
          These are the current family instructions shared across profiles. The follower checks the words so far
          while Sammy continues. It gets an age range when available and uses a gentle PG standard when age is
          unknown.
        </p>
        <p className="muted small">
          Follower version <code>{followerVersion}</code> covers the first three prompts. The other sections
          show the family rules for each task. File and project checks add instructions for the specific
          material.
        </p>
        <div className="divide-y divide-border">
          {sections.map(([title, ...prompts], index) => (
            <details key={title} open={index === 0} className="py-3">
              <summary>{title}</summary>
              {prompts.map((prompt, i) => (
                <p key={i} className="review-passage">
                  {prompt}
                </p>
              ))}
            </details>
          ))}
        </div>
        <p className="muted small">
          The app also checks for obvious profanity and explicit descriptions locally. A review outage can leave
          an ordinary reply visible. Rewrites, files and new memories need approval first.
        </p>
      </SettingsSection>
      <Link className="inline-link settings-related" href={householdAdminUrl("controls", profile)}>
        <ArrowLeft size={16} aria-hidden /> Parental controls
      </Link>
    </>
  );
}
