import Link from "next/link";
import { headers } from "next/headers";
import { scopedDb } from "../../../lib/db-scope";
import { householdActor } from "../../../lib/household";
import { householdUrl } from "../../../lib/household-controls";
import { Brand } from "../../sammy";

// The About routes are public. Look up operator details only for a signed-in
// member and keep them out of page metadata, sign-in and support defaults.
async function signedInOperator() {
  const request = await headers();
  if (!request.has("cookie")) return;
  const actor = await householdActor(request);
  if (!actor) return;
  const operator = (
    await scopedDb("", actor.userId).query<{
      display_name: string | null;
      support_contact: string | null;
      privacy_url: string | null;
    }>("SELECT display_name,support_contact,privacy_url FROM households WHERE id=$1", [actor.householdId])
  ).rows[0];
  if (operator) return { ...operator, profile: actor.role === "member" ? actor.profileId : null };
}

export default async function AboutLayout({ children }: { children: React.ReactNode }) {
  const operator = await signedInOperator();
  return (
    <>
      <header className="app-header">
        <div className="topbar">
          <Link href="/account/about" className="brand-link">
            <Brand />
          </Link>
          <Link
            href={operator?.profile ? householdUrl(operator.profile, "settings") : operator ? "/" : "/sign-in"}
            className="text-link"
          >
            {operator?.profile ? "Back to settings" : operator ? "Back to Sammy" : "Sign in"}
          </Link>
        </div>
      </header>
      <main className="about-page">
        {children}
        <section className="about-copy operator-contact" id="operator">
          <h2>{operator?.display_name || "Need help?"}</h2>
          <p>
            To see or remove your information, ask{" "}
            <strong>{operator?.support_contact || "your household owner"}</strong>.
          </p>
          {operator?.privacy_url && (
            <a className="text-link" href={operator.privacy_url} rel="noreferrer nofollow">
              Household privacy information
            </a>
          )}
        </section>
        <nav aria-label="About Sammy" className="about-links">
          <Link className="text-link" href="/account/about">
            About
          </Link>
          <Link className="text-link" href="/account/about/privacy">
            Privacy
          </Link>
          <Link className="text-link" href="/account/about/terms">
            Terms of use
          </Link>
        </nav>
      </main>
    </>
  );
}
