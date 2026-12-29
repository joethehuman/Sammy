import { workspaceContext } from "../../../workspace-context";
import { noteDisclosure } from "../../../../lib/note-disclosure";
import { ReviewArchiveNotice } from "./review-archive";

export const metadata = { title: "How Sammy uses your information" };

export default async function Privacy() {
  const profile = (await workspaceContext(undefined, undefined))?.profile;
  return (
    <article className="about-copy">
      <h1>How Sammy uses your information</h1>
      <p>
        Your household owner can read your chats and open your profile. Other services help Sammy answer. If
        you’re unsure about sharing something or want help removing it, ask the person who runs your household.{" "}
        <a className="text-link" href="#operator">
          Find help
        </a>
      </p>
      <section>
        <h2>Sammy profiles</h2>
        <p>
          Sammy uses your sign-in, profile settings, and device pairing to deliver your household account. It
          stores your chats, voice transcripts, memories you keep, saved items, and project files so you can
          return to them. Sammy uses hosting, speech, and AI services to operate these features. Your household
          admin can view profile conversations and saved work.
        </p>
        <p>
          To personalize chats, calls and voice notes, Sammy shares your profile name and any preferred name,
          gender or pronouns you enter with the AI service answering you. Your household owner can supply an age
          range without a birth date or leave both blank. If your admin adds your birthday, Sammy uses it to
          share your current age and whether your birthday is today or in the next week. The full date stays in
          your profile. These settings work even when automatic memory is off.
        </p>
        <p>
          When you dictate in the web app, your browser records your voice for up to 90 seconds. Cancel while
          recording to discard it. When you stop, send, or reach the time limit, Sammy sends the recording to
          OpenAI for transcription. Sammy keeps no audio copy. The transcript joins your chat only when you send
          it.
        </p>
      </section>
      <section>
        <h2>Who can see your activity</h2>
        <p>
          The owner can open your profile, read your conversations, inspect saved work and act using your
          enabled connections. Someone holding a paired handheld can speak as you. Ask the owner to disconnect a
          lost device.
        </p>
        <p>
          Sammy’s rules apply before the answer. During chat or a call you can see or hear words before a second
          check finishes. The check may remove an answer, replace it or stop playback. If it is unavailable an
          answer can remain.
        </p>
        <ReviewArchiveNotice />
        <p>
          Household and profile instructions go to the answering service. An owner can read previous versions.
          Ask them to keep private details out. Turning memory off stops new saves and the use of saved facts.
          You can delete individual facts in Settings. This leaves the original conversation intact.
        </p>
      </section>
      <section>
        <h2>What leaves this installation</h2>
        <p>
          Depending on the operator’s choices, DigitalOcean or OpenAI can receive questions, relevant history,
          files, tool results, memory evidence and content for review. A remote project computer can receive
          selected files, an assignment and relevant past work. Private storage can hold saved images and
          documents. Ask your operator about provider retention before sharing sensitive information.
        </p>
        <p>
          If you ask Sammy to crop a picture, the service that checks the edit can see previews of the original
          and the cropped picture. Remove anything private before uploading a photo.
        </p>
        <p>
          Live calls send audio continuously to OpenAI. {noteDisclosure(profile)} Browser dictation sends a
          recording for transcription when you stop. You can edit the draft before sending a message.
        </p>
        <p>
          Web requests can share a search query or retrieve content from an outside site. Weather requests can
          share a city or coordinates. Browser location requires a separate permission. Turning a tool off
          cannot recall data already sent, erase prior replies or revoke permissions in your browser.
        </p>
      </section>
      <section>
        <h2>What Google Workspace can access</h2>
        <p>
          When you connect Google, Sammy receives your Google account identifier, email address, and the
          permissions you authorize. Drive, Docs, Sheets, and Slides use file-specific access to work with files
          available to Sammy. Gmail permissions allow it to search and read messages and send messages you
          approve.
        </p>
        <p>
          Sammy stores the connection and encrypts the refresh credential. Sammy can search and read files
          available to Sammy in enabled services without another prompt. You or a household admin acting in your
          profile must approve each file change and every Gmail action in chat. An admin acting in your profile
          can access the Google services you enable and review their results. DigitalOcean Action Gateway routes
          each action using a one-use reference. Sammy passes the authorized request to Google. Action Gateway
          receives neither Google credentials nor the response content.
        </p>
      </section>
      <section>
        <h2>Using a Google result in Sammy</h2>
        <p>
          When Sammy reads files or you approve a Gmail search or read, the relevant result may be sent to the
          AI services that provide the reply, including DigitalOcean or OpenAI, to finish your request. Details
          included in the published reply become part of your conversation. Your household admin can see that
          reply.
        </p>
        <p>
          Sammy uses Google Workspace data for the Google features you request. It does not use that data for
          advertising, sale, or training general-purpose AI models. Operators enabling this integration should
          review the Limited Use requirements in the{" "}
          <a
            className="text-link"
            href="https://developers.google.com/workspace/workspace-api-user-data-developer-policy"
          >
            Google Workspace User Data and Developer Policy
          </a>
          .
        </p>
      </section>
      <section>
        <h2>Disconnect and delete</h2>
        <p>
          Completed action results are available for up to one hour. Pending requests expire after up to one
          day. Disconnecting Google in Sammy removes the stored connection and action records for that profile.
          You can also revoke the grant in your{" "}
          <a className="text-link" href="https://myaccount.google.com/connections">
            Google Account settings
          </a>
          . Revoking there can affect other profiles connected to the same account.
        </p>
        <p>
          Disconnecting Google leaves files and sent messages in Google and any published replies in Sammy.
          Manage Google files and messages in Google.
        </p>
        <p>
          Turning off Google access removes the saved refresh credential. You will need to connect again to
          resume using Google. An action already received by Google may still finish.
        </p>
      </section>
    </article>
  );
}
