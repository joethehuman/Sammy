import Link from "next/link";

export const metadata = { title: "Sammy terms of use" };

export default function Terms() {
  return (
    <article className="about-copy">
      <h1>Sammy terms of use</h1>
      <section>
        <h2>Using Sammy</h2>
        <p>
          Sammy is for invited household members. Use your assigned profile and keep your Sammy sign-in private.
          A parent or guardian supervises children’s use.
        </p>
      </section>
      <section>
        <h2>Connected Google accounts</h2>
        <p>
          Connect a Google account you have permission to use in this household. Household admins can use its
          enabled services when acting in your Sammy profile. Enabled file services allow Sammy to search and
          read available files for a request. Each file change and Gmail action needs approval in the
          conversation. Review the recipients and message text before approving a Gmail send. Google’s own terms
          apply to your account and its services. You can turn off individual services or disconnect Google from
          your Sammy profile settings.
        </p>
      </section>
      <section>
        <h2>AI replies and support</h2>
        <p>
          Sammy can make mistakes. Check important information and work before using or sharing it. See the{" "}
          <Link className="text-link" href="/account/about/privacy">
            privacy policy
          </Link>{" "}
          for how Sammy handles your information.
        </p>
      </section>
      <section>
        <h2>Software license</h2>
        <p>
          Sammy software © 2026 Joseph DeSapio. The original software is available under the{" "}
          <a className="text-link" href="https://www.elastic.co/licensing/elastic-license" rel="noreferrer">
            Elastic License 2.0
          </a>
          . The source includes separate terms for artwork and third-party material. Contact your household
          owner for help with this installation.
        </p>
      </section>
    </article>
  );
}
