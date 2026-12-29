import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, ChevronRight, History, Shield } from "lucide-react";
import { SettingsSection } from "../../../../components/ui/settings-section";
import { uuid } from "../../../../lib/household";
import { scopedDb } from "../../../../lib/db-scope";
import { householdAdminUrl, replyReviewUrl } from "../../../../lib/household-admin-url";
import { modelNames } from "../../../../lib/household-models";
import { replyCategories } from "../../../../lib/reply-review";
import { assessments, listReplyReviews, readReplyReview, sources } from "../../../../lib/reply-review-history";
import { saveReplyAssessment } from "../../../household-admin-actions";
import { ProfilePicker } from "../../../household-navigation";
import { SettingsForm, SettingsFooter } from "../../../settings-form";
import { Submit } from "../../../submit";
import { adminActor } from "../owner";
import { ReviewInstructions } from "./instructions";

type Review = NonNullable<Awaited<ReturnType<typeof readReplyReview>>>;

function decision(review: Pick<Review, "pending" | "replaced">) {
  if (review.replaced) return "Rephrased";
  return review.pending ? "Rephrasing" : "Removed";
}

// Treat every stored string as plain text, including markup and model output.
function Passage({ text, quote }: { text: string; quote?: string }) {
  const start = quote ? text.indexOf(quote) : -1;
  return (
    <p dir="auto" className="review-passage">
      {!quote || start < 0 ? (
        text
      ) : (
        <>
          {text.slice(0, start)}
          <mark>{quote}</mark>
          {text.slice(start + quote.length)}
        </>
      )}
    </p>
  );
}

function Evidence({ review }: { review: Review }) {
  const data = review.detail;
  if (!data) return <p className="notice">The original wording is unavailable for this review.</p>;
  const { checked, generated, published, flag } = data;
  const model =
    data.model === "direct:gpt-live-1.1"
      ? "GPT-Live 1.1 (OpenAI Direct)"
      : (modelNames[data.model] ?? data.model);
  const reviewer =
    flag.reviewer === "local" ? "Local family rule" : (modelNames[flag.reviewer] ?? flag.reviewer);
  const confirmation =
    flag.confirmation &&
    {
      confirmed: "A second check agreed the wording was too intense.",
      escalated: "A second check recommended removal.",
      unavailable: "The second check was unavailable.",
    }[flag.confirmation];
  return (
    <>
      <div className="review-summary">
        <p>
          <strong>{replyCategories[flag.category]}</strong>
        </p>
        {flag.reason && <p dir="auto">{flag.reason}</p>}
        {confirmation && <p>{confirmation}</p>}
        {review.verdict === "rephrase" && !review.pending && !review.replaced && (
          <p>
            {review.source === "call"
              ? "Sammy ended the call without replaying the reply."
              : "The reviewer suggested gentler wording. No replacement was published."}
          </p>
        )}
        {!flag.quote && <p className="muted small">The check didn’t identify a verified passage.</p>}
      </div>
      <dl className="review-details">
        <div>
          <dt>Sammy</dt>
          <dd>{model}</dd>
        </div>
        <div>
          <dt>Reviewer</dt>
          <dd>{reviewer}</dd>
        </div>
        {flag.ageBand && (
          <div>
            <dt>Age range used</dt>
            <dd>{flag.ageBand === "unknown" ? "Unknown · gentle PG" : flag.ageBand}</dd>
          </div>
        )}
        <div>
          <dt>Earlier approvals</dt>
          <dd>{data.earlierApprovals}</dd>
        </div>
        <div>
          <dt>Follower instructions</dt>
          <dd>
            <code>{data.followerVersion}</code>
          </dd>
        </div>
        <div>
          <dt>Time to decision</dt>
          <dd>
            {(data.elapsedMs / 1000).toFixed(2)} s · {(data.reviewMs / 1000).toFixed(2)} s for the last check
          </dd>
        </div>
      </dl>
      <div>
        <h3>Member’s question</h3>
        {data.question ? <Passage text={data.question} /> : <p className="muted">No question was captured.</p>}
      </div>
      <div>
        <h3>{review.source === "call" ? "Transcript the reviewer checked" : "Reply the reviewer checked"}</h3>
        <Passage text={checked} quote={flag.quote} />
        {flag.quote && <p className="muted small">The highlight matches the reviewer’s quote.</p>}
      </div>
      {generated !== checked && (
        <details>
          <summary>Everything generated when the decision arrived</summary>
          <Passage text={generated} />
        </details>
      )}
      {published && published !== generated && published !== checked && (
        <details>
          <summary>Last published preview</summary>
          <Passage text={published} />
        </details>
      )}
      <p className="muted small">
        {generated === checked && "The checked text matches everything captured at the decision. "}
        {!published
          ? "No earlier preview was recorded. "
          : published === generated
            ? "The last preview matched the generated text. "
            : published === checked
              ? "The last preview matched the checked text. "
              : ""}
        A stream can stop mid-sentence. We can’t tell exactly how much the member saw or heard.
      </p>
      {review.replacement && (
        <div>
          <h3>Approved replacement</h3>
          <Passage text={review.replacement} />
        </div>
      )}
    </>
  );
}

type Query = { profile?: string; item?: string; before?: string; saved?: string; instructions?: string };
export default async function ReplyReviews({ searchParams }: { searchParams: Promise<Query> }) {
  const [actor, query] = await Promise.all([adminActor(), searchParams]);
  if (!actor) redirect("/sign-in");
  if (
    actor.role !== "owner" ||
    !query.profile ||
    !uuid.test(query.profile) ||
    (query.item !== undefined && !uuid.test(query.item)) ||
    (query.before !== undefined && !uuid.test(query.before))
  )
    notFound();

  const profiles = (
    await scopedDb("", actor.userId).query<{ id: string; name: string; zone: string; days: number }>(
      "SELECT p.id,p.name,h.time_zone AS zone,h.reply_review_days AS days FROM profiles p JOIN households h ON h.id=p.household_id WHERE p.household_id=$1 ORDER BY p.name,p.id",
      [actor.householdId],
    )
  ).rows;
  const profile = profiles.find((p) => p.id === query.profile);
  if (!profile) notFound();
  if (query.instructions === "1") return <ReviewInstructions profile={profile.id} before={query.before} />;
  const base = replyReviewUrl(profile.id, undefined, query.before);
  const dates = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: profile.zone,
  });
  if (query.item) {
    const review = await readReplyReview(actor, profile.id, query.item);
    if (!review) notFound();
    return (
      <>
        <div className="settings-title">
          <h1>Reply review</h1>
          <Link className="inline-link" aria-label={"Review history for " + profile.name} href={base}>
            <ArrowLeft size={16} aria-hidden /> Review history
          </Link>
        </div>
        <div className="reply-review">
          <div className="settings-stack">
            <SettingsSection title={decision(review) + " · " + profile.name} icon={<Shield />}>
              <p className="muted small">
                {sources[review.source]} · {dates.format(review.created_at)} · {profile.zone}
              </p>
              <p className="muted small">
                Scheduled to expire {dates.format(review.expires_at)} · {profile.zone}
              </p>
              <Evidence review={review} />
              <Link className="inline-link" href={base + "&instructions=1"} prefetch={false}>
                Current instructions
              </Link>
            </SettingsSection>
            <SettingsSection title="How should Sammy have handled the original?" icon={<History />}>
              <p className="muted small">
                Your feedback helps evaluate future changes. It won’t restore the reply or change the family
                rules.
              </p>
              <SettingsForm action={saveReplyAssessment} success="Feedback saved.">
                <input type="hidden" name="profile" value={profile.id} />
                <input type="hidden" name="id" value={review.id} />
                {query.before && <input type="hidden" name="before" value={query.before} />}
                <SettingsFooter>
                  {Object.entries(assessments).map(([value, label]) => (
                    <Submit
                      key={value}
                      name="assessment"
                      value={value}
                      variant={review.assessment === value ? "default" : "outline"}
                      aria-pressed={review.assessment === value}
                    >
                      {label}
                    </Submit>
                  ))}
                </SettingsFooter>
              </SettingsForm>
              {review.assessment && (
                <p className="muted small" role="status">
                  {query.saved === "1" ? "Feedback saved" : "Your feedback"} · {assessments[review.assessment]}
                </p>
              )}
            </SettingsSection>
          </div>
        </div>
      </>
    );
  }
  const entries = await listReplyReviews(actor, profile.id, query.before);
  return (
    <>
      <div className="settings-title">
        <h1>Review history</h1>
        <ProfilePicker
          selected={profile}
          profiles={profiles.map((p) => ({ ...p, href: replyReviewUrl(p.id) }))}
        />
      </div>
      <SettingsSection title="Removed and rephrased replies" icon={<History />} className="reply-review">
        <p className="muted small">
          {profile.days
            ? "Only owners can inspect these questions and original replies. Your household keeps them for up to " +
              profile.days +
              " days. Some passages may be upsetting."
            : "Review history is off for this household. Safety checks and withdrawals continue."}{" "}
          <Link className="text-link" href={base + "&instructions=1"} prefetch={false}>
            Current instructions
          </Link>
        </p>
        {profile.days > 0 && !entries.length && (
          <p>
            {query.before
              ? "No older reviews available."
              : "No review records available for " + profile.name + "."}
          </p>
        )}
        <ul className="review-list" role="list">
          {entries.slice(0, 20).map((entry) => (
            <li key={entry.id}>
              <a href={replyReviewUrl(profile.id, entry.id, query.before)}>
                <div>
                  <strong>{replyCategories[entry.category]}</strong>
                  <p className="muted small">
                    {dates.format(entry.created_at)} · {sources[entry.source]} · {decision(entry)}
                  </p>
                </div>
                <span className="small">
                  {entry.assessment ? assessments[entry.assessment] : "Review reply"}
                </span>
                <ChevronRight size={17} aria-hidden />
              </a>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-4">
          {query.before && (
            <Link className="text-link" href={replyReviewUrl(profile.id)}>
              Newest reviews
            </Link>
          )}
          {entries.length > 20 && (
            <Link className="text-link" href={replyReviewUrl(profile.id, undefined, entries[19].id)}>
              Older reviews
            </Link>
          )}
        </div>
      </SettingsSection>
      <Link className="inline-link settings-related" href={householdAdminUrl("controls", profile.id)}>
        <ArrowLeft size={16} aria-hidden /> Rules for {profile.name}
      </Link>
    </>
  );
}
