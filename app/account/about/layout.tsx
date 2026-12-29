import Link from "next/link";
import { headers } from "next/headers";
import { scopedDb } from "../../../lib/db-scope";
import { householdActor } from "../../../lib/household";
import { Brand } from "../../sammy";

// The About routes are public. Look up operator details only for a signed-in
// member and keep them out of page metadata, sign-in and support defaults.
async function signedInOperator() {
  const request = await headers();
  if (!request.has("cookie")) return;
  const actor = await householdActor(request);
  if (!actor) return;
  return (
    await scopedDb("", actor.userId).query<{
      display_name: string | null;
      support_contact: string | null;
      privacy_url: string | null;
    }>("SELECT display_name,support_contact,privacy_url FROM households WHERE id=$1", [actor.householdId])
  ).rows[0];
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
          <Link href={operator ? "/" : "/sign-in"} className="text-link">
            {operator ? "Back to Sammy" : "Sign in"}
          </Link>
        </div>
      </header>
      <main className="about-page">
        {children}
        <section className="about-copy operator-contact" id="operator">
          <h2>{operator?.display_name || "Your household"}</h2>
          <p>For help or to request access or deletion, contact the person who runs your installation.</p>
          {operator?.support_contact && <p>{operator.support_contact}</p>}
          {operator?.privacy_url && (
            <a className="text-link" href={operator.privacy_url} rel="noreferrer nofollow">
              Your operator’s privacy information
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
