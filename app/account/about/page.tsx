import { SammyOrbit } from "../../sammy";

export const metadata = { title: "About Sammy" };

export default function About() {
  return (
    <article className="about-copy">
      <div className="about-intro">
        <div>
          <h1>Meet Sammy</h1>
          <p>
            Sammy is a private family app for talking with Sammy, saving notes and pictures, and working on
            projects in chat or on a paired voice device. Your household admin creates your profile and manages
            your Sammy sign-in.
          </p>
        </div>
        <SammyOrbit />
      </div>
      <section>
        <h2>Who runs Sammy?</h2>
        <p>
          The original Sammy app was created by @joethehuman. Each household runs its own copy. Its owner
          chooses what services to connect, sets parental controls and can act in a member’s profile. Ask the
          household owner which features are available here.
        </p>
      </section>
      <section>
        <h2>Google Workspace</h2>
        <p>
          From a Sammy profile, you can connect a Google account and choose which services Sammy can use. Sammy
          can make editable Google Docs, Sheets, and Slides, work with files available to Sammy in Drive, and
          help read or send Gmail. Sammy can read available files in enabled services directly. You approve each
          file change and each Gmail action in chat.
        </p>
        <p>Google Workspace is optional. You can use Sammy with your Sammy sign-in.</p>
      </section>
    </article>
  );
}
