import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { scopedDb } from "../../../../lib/db-scope";
import { uuid } from "../../../../lib/household";
import { modelNames } from "../../../../lib/household-models";
import { ProfilePicker } from "../../../household-navigation";
import { adminActor } from "../owner";

const labels: Record<string, string> = {
  ALLOW: "Approved",
  DRAFT: "Approved with a limitation",
  REVISE: "Correction requested",
  PROGRESS: "Further correction requested",
  DECLINE: "Withheld",
};

export default async function ReviewHistory({
  searchParams,
}: {
  searchParams: Promise<{ profile?: string; before?: string }>;
}) {
  const [actor, query] = await Promise.all([adminActor(), searchParams]);
  if (!actor) redirect("/sign-in");
  if (actor.role !== "owner") notFound();
  const profiles = (
    await scopedDb("", actor.userId).query<{ id: string; name: string }>(
      "SELECT id,name FROM profiles WHERE household_id=$1 ORDER BY name,id",
      [actor.householdId],
    )
  ).rows;
  const profile = profiles.find((p) => p.id === query.profile) ?? (!query.profile && profiles[0]);
  if ((query.profile && !profile) || (query.before && !uuid.test(query.before))) notFound();
  const base = "/account/household/reviews";
  const reviews = profile
    ? (
        await scopedDb(profile.id, actor.userId).query<{
          id: string;
          step: number;
          title: string;
          created_at: Date;
          reviewer: string | null;
          verdict: string;
          submission: string | null;
          filename: string | null;
        }>(
          `SELECT r.id,r.step,r.created_at,r.reviewer,r.verdict,r.submission,r.filename,
      coalesce(c.family_display_title,CASE WHEN NOT c.private_google_title THEN c.project_title END,'Project') AS title
    FROM project_reviews r JOIN turns t ON t.id=r.turn_id JOIN conversations c ON c.id=t.conversation_id
    WHERE r.profile_id=$1 AND ($2::uuid IS NULL OR (r.created_at,r.id) <
      (SELECT created_at,id FROM project_reviews WHERE id=$2))
    ORDER BY r.created_at DESC,r.id DESC LIMIT 21`,
          [profile.id, query.before ?? null],
        )
      ).rows
    : [];
  return (
    <>
      <div className="settings-title">
        <h1>Project review history</h1>
        <ProfilePicker
          selected={profile || undefined}
          profiles={profiles.map((p) => ({ ...p, href: base + "?profile=" + p.id }))}
        />
      </div>
      <section className="form-stack project-reviews">
        {!reviews.length && <p>No project reviews on this page.</p>}
        {reviews.slice(0, 20).map((r) => {
          const [verdict, ...feedback] = r.verdict.split(" ");
          return (
            <details key={r.id}>
              <summary>
                {r.title} · Review step {r.step} · {labels[verdict] ?? verdict}
              </summary>
              <p>
                {r.created_at.toISOString().replace("T", " ").slice(0, 19)} UTC ·{" "}
                {r.reviewer ? (modelNames[r.reviewer] ?? r.reviewer) : "Family content check"}
              </p>
              {feedback.length > 0 && (
                <p className="whitespace-pre-wrap">
                  <strong>Reviewer feedback</strong>
                  <br />
                  {feedback.join(" ")}
                </p>
              )}
              {r.submission && (
                <p className="whitespace-pre-wrap break-words">
                  <strong>Helper submission</strong>
                  <br />
                  {r.submission}
                </p>
              )}
              {profile && r.filename && (
                <a className="text-link" href={base + "/" + r.id + "?profile=" + profile.id}>
                  Download {r.filename}
                </a>
              )}
            </details>
          );
        })}
        {profile && (query.before || reviews.length > 20) && (
          <nav className="review-links" aria-label="Project review pages">
            {query.before && (
              <Link className="text-link" href={base + "?profile=" + profile.id}>
                Newest reviews
              </Link>
            )}
            {reviews.length > 20 && (
              <Link className="text-link" href={base + "?profile=" + profile.id + "&before=" + reviews[19].id}>
                Older reviews
              </Link>
            )}
          </nav>
        )}
      </section>
      <Link className="inline-link settings-related" href="/account/household/models">
        Household models
      </Link>
    </>
  );
}
