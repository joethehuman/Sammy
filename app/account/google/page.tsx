import { randomUUID } from "node:crypto";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  Cable,
  CircleAlert,
  CircleCheck,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  HardDrive,
  LockKeyhole,
  Mail,
  Presentation,
} from "lucide-react";
import { Card } from "../../../components/ui/card";
import { objectValue } from "../../../lib/google-gateway";
import { SettingsSection } from "../../../components/ui/settings-section";
import { gmailSendArguments, gmailSendTool } from "../../../lib/google-gmail";
import { GoogleChanges } from "../../google-changes";
import { googleApprovalPreview } from "../../../lib/google-approval-preview";
import { googleProducts, googleServices } from "../../../lib/google-tools";
import { googleSettings, googleWorkspaceConfigured } from "../../../lib/google-account";
import { googleReview, googleResultLinks } from "../../../lib/google-workspace";
import { householdActor } from "../../../lib/household";
import { householdUrl } from "../../../lib/household-controls";
import { AdminProfileBanner } from "../../admin-profile-banner";
import { SignIn } from "../../auth-form";
import { SignInView } from "../../sammy";
import { SettingsForm, SettingsFooter } from "../../settings-form";
import { ConfirmDisconnect } from "../../confirm-disconnect";
import "../../settings.css";
import { Submit } from "../../submit";
import { changeGoogleConnection, continueGoogleConversation, reviewGoogleAction } from "./actions";

export const metadata = { title: "Google Workspace · Sammy", referrer: "no-referrer" as const };

const serviceDetails = {
  "google-drive": { icon: HardDrive, description: "Find files available to Sammy and create folders." },
  "google-docs": { icon: FileText, description: "Read, create and edit documents." },
  "google-sheets": { icon: FileSpreadsheet, description: "Create spreadsheets and read or update cells." },
  "google-slides": { icon: Presentation, description: "Read, create and edit presentations." },
  gmail: { icon: Mail, description: "Search and read messages, and send email with your approval." },
} satisfies Record<keyof typeof googleProducts, { icon: typeof Cable; description: string }>;

const actionStatus: Record<string, string> = {
  pending: "Review the details before allowing this action.",
  running: "This action is already in progress. Refresh this page to check the result.",
  complete: "Google completed this action.",
  failed: "This action could not start. Check your Google connection and ask Sammy to try again.",
  unknown: "Google did not confirm this action. Check the destination before asking Sammy to try again.",
  declined: "This request was declined.",
};

function ReadableArguments({ tool, args }: { tool: string; args: Record<string, unknown> }) {
  const email = gmailSendTool(tool) ? gmailSendArguments(args) : undefined;
  if (email)
    return (
      <>
        <dl>
          <dt>From</dt>
          <dd>{email.from}</dd>
          <dt>To</dt>
          <dd>{email.to.join(", ")}</dd>
          {email.cc.length ? (
            <>
              <dt>Cc</dt>
              <dd>{email.cc.join(", ")}</dd>
            </>
          ) : null}
          {email.bcc.length ? (
            <>
              <dt>Bcc</dt>
              <dd>{email.bcc.join(", ")}</dd>
            </>
          ) : null}
          <dt>Subject</dt>
          <dd>{email.subject}</dd>
        </dl>
        <pre className="google-payload">{email.body}</pre>
      </>
    );
  const preview = googleApprovalPreview(tool, args);
  if (preview && !gmailSendTool(tool))
    return (
      <>
        {preview.target ? (
          <a className="text-link" href={preview.target} target="_blank" rel="noreferrer">
            Open the target in Google
          </a>
        ) : null}
        <GoogleChanges changes={preview.changes} />
      </>
    );
  return <p>These details are unavailable. Ask Sammy to prepare a new request.</p>;
}

// Older review links can still have a result waiting to be shared with Sammy.
function GoogleResult({ value }: { value: unknown }) {
  const result = objectValue(value);
  if (!result) return null;
  if (result.truncated) return <p>Only part of the result was available.</p>;
  if (Array.isArray(result.files)) {
    const names = result.files
      .map((file) => objectValue(file)?.name)
      .filter((name): name is string => typeof name === "string");
    return names.length ? (
      <ul>
        {names.map((name, index) => (
          <li key={index}>{name}</li>
        ))}
      </ul>
    ) : (
      <p>No files found.</p>
    );
  }
  if (Array.isArray(result.messages)) return <p>Matching messages found · {result.messages.length}</p>;
  if (typeof result.body === "string" || typeof result.snippet === "string") {
    const body = typeof result.body === "string" && result.body ? result.body : result.snippet;
    return (
      <details>
        <summary>View message</summary>
        <p className="google-payload">{typeof body === "string" && body}</p>
      </details>
    );
  }
  if (Array.isArray(result.values)) {
    const rows = result.values
      .filter(Array.isArray)
      .map((row) => row.map((cell) => (cell == null ? "" : String(cell))));
    return <GoogleChanges changes={[{ title: "Spreadsheet cells", rows }]} />;
  }
  return null;
}

export default async function GoogleWorkspacePage({
  searchParams,
}: {
  searchParams: Promise<{ action?: string; notice?: string; profile?: string }>;
}) {
  const requestHeaders = await headers();
  const actor = requestHeaders.has("cookie") ? await householdActor(requestHeaders) : null;
  if (!actor)
    return (
      <SignInView>
        <p className="google-login-hint">
          <LockKeyhole size={16} aria-hidden /> Sign in to manage Google connections.
        </p>
        <SignIn />
      </SignInView>
    );
  const { action: id, notice, profile } = await searchParams;
  if (id) {
    const action = await googleReview(actor, id, profile);
    if (!action || action.inline_approval) notFound();
    const links = googleResultLinks(action.result);
    const back = householdUrl(action.profileId, "chat", { conversation: action.conversation_id });
    const content = (
      <main className="google-workspace panel-stack">
        <Link className="text-link" href={back}>
          Back to conversation
        </Link>
        <SettingsSection title={action.title} icon={<FileCheck2 />}>
          <p role="status">
            {notice === "action"
              ? "The result could not be saved. Check Google before trying again."
              : actionStatus[action.status]}
          </p>
          {action.status === "pending" && action.arguments ? (
            <>
              <p>
                Approval runs this action on the Google account connected to this profile. Continue in Sammy to
                use the result in this conversation.
              </p>
              <ReadableArguments tool={action.tool} args={action.arguments} />
              <form action={reviewGoogleAction} className="google-controls">
                <input type="hidden" name="action" value={action.id} />
                <input type="hidden" name="profile" value={action.profileId} />
                <Submit
                  name="decision"
                  value="approve"
                  disabled={
                    !action.available || (gmailSendTool(action.tool) && !gmailSendArguments(action.arguments))
                  }
                >
                  {gmailSendTool(action.tool) ? "Approve and send" : "Approve action"}
                </Submit>
                <Submit name="decision" value="decline" secondary>
                  Decline
                </Submit>
              </form>
            </>
          ) : null}
          {action.status === "complete" ? (
            <>
              {links.map((link) => (
                <a className="text-link" key={link} href={link} target="_blank" rel="noreferrer">
                  Open in Google
                </a>
              ))}
              <GoogleResult value={action.result} />
              {action.available ? (
                <form action={continueGoogleConversation}>
                  <input type="hidden" name="action" value={action.id} />
                  <input type="hidden" name="profile" value={action.profileId} />
                  <input type="hidden" name="turn" value={randomUUID()} />
                  <p className="muted">
                    Continuing shares this result with Sammy’s AI service for this request. Your household admin
                    can see the reply.
                  </p>
                  <Submit>Continue in Sammy</Submit>
                </form>
              ) : (
                <p className="muted">Google access is required to use this result in chat.</p>
              )}
            </>
          ) : null}
        </SettingsSection>
      </main>
    );
    return (
      <>
        {actor.role === "owner" && <AdminProfileBanner profileName={action.profile_name} />}
        {content}
      </>
    );
  }

  const profileId = profile ?? actor.profileId;
  if (!profileId)
    return (
      <main className="google-workspace google-settings panel-stack">
        <Link className="inline-link google-back" href="/">
          <ArrowLeft size={16} aria-hidden /> Back to household
        </Link>
        <h1>Google Workspace</h1>
        <SettingsSection title="Open a member’s profile" icon={<Cable />}>
          <p>
            From the household, open a member’s profile and go to <strong>Settings → Google Workspace</strong>.
          </p>
        </SettingsSection>
      </main>
    );
  if (typeof profileId !== "string") notFound();
  const settings = await googleSettings(actor, profileId);
  if (!settings) notFound();
  const { profile: targetProfile, hasMember, account, allowed } = settings;
  const changeConnection = changeGoogleConnection.bind(null, settings.revision);
  const admin = actor.role === "owner";
  const configured = googleWorkspaceConfigured();
  const settingsUrl = householdUrl(targetProfile, "settings") + (account || allowed ? "#google" : "");
  const services = googleServices(Object.keys(serviceDetails));
  const message =
    notice === "consent" && allowed && configured
      ? "Google didn’t finish connecting your account. Start a new connection to try again."
      : notice === "services"
        ? "Select at least one service."
        : notice === "connection"
          ? "The connection couldn’t be updated. Try again in a moment."
          : undefined;
  const content = (
    <main className="google-workspace google-settings panel-stack">
      <Link className="inline-link google-back" href={settingsUrl}>
        <ArrowLeft size={16} aria-hidden /> Back to settings
      </Link>
      <header className="google-header">
        <span className="google-header-icon" aria-hidden>
          <Cable size={22} />
        </span>
        <h1>Google Workspace</h1>
        {allowed && configured && (
          <p>
            {admin ? (
              <>
                Choose the Google services Sammy can use for <strong>{targetProfile.name}</strong>.
              </>
            ) : (
              "Choose the Google services Sammy can use in chat and projects."
            )}
          </p>
        )}
      </header>
      {message ? (
        <p className="google-notice" role="alert">
          <CircleAlert size={18} aria-hidden /> {message}
        </p>
      ) : null}
      {account ? (
        <Card className="google-account-summary">
          <div>
            <p className="google-account-email">
              {allowed && configured && !account.needs_reauth ? (
                <CircleCheck size={17} aria-hidden />
              ) : (
                <CircleAlert size={17} aria-hidden />
              )}
              {account.email}
            </p>
            <p className="muted" role="status">
              {!allowed || !configured
                ? "Inactive"
                : account.needs_reauth
                  ? "Reconnect to restore access."
                  : "Connected"}
            </p>
          </div>
          <ConfirmDisconnect
            key={settings.revision}
            label="Disconnect account"
            title={`Disconnect ${account.email} from ${targetProfile.name}’s profile?`}
            description="This removes the connection and its approval history for this profile. Other profiles keep their connections."
            action={changeConnection}
          >
            {admin ? <input type="hidden" name="profile" value={profileId} /> : null}
            <input type="hidden" name="operation" value="disconnect" />
          </ConfirmDisconnect>
        </Card>
      ) : null}
      {!allowed ? (
        <Card className="google-empty">
          <p>
            Google Workspace is off for this profile.{" "}
            {admin
              ? "Allow Google in household settings and the profile’s rules before connecting."
              : "Your household admin manages this setting."}
          </p>
          {account && (
            <p>
              You can disconnect this account now. If access is allowed again, you’ll need to reconnect first.
            </p>
          )}
        </Card>
      ) : !configured ? (
        <Card className="google-empty">
          <p>
            Google Workspace is unavailable on this installation. The operator can check the Google settings.
          </p>
        </Card>
      ) : !hasMember ? (
        <Card className="google-empty">
          <p>Set up a Sammy sign-in for {targetProfile.name} before connecting Google.</p>
          <Link className="text-link" href={householdUrl(targetProfile, "manage") + "#sign-in"}>
            Set up member sign-in
          </Link>
        </Card>
      ) : (
        <SettingsForm
          key={profileId + (account ? "-connected" : "-setup")}
          action={changeConnection}
          success="Google services saved."
          className="panel-stack"
        >
          {admin ? <input type="hidden" name="profile" value={profileId} /> : null}
          <fieldset key={settings.revision} className="google-connections">
            <legend className="sr-only">Google services</legend>
            {services.map((product) => {
              const { icon: Icon, description } = serviceDetails[product];
              return (
                <Card asChild key={product}>
                  <label className="google-service-choice">
                    <span className="google-service-icon" data-product={product} aria-hidden>
                      <Icon size={20} />
                    </span>
                    <span>
                      <strong>{googleProducts[product]}</strong>
                      <small>{description}</small>
                    </span>
                    <input
                      type="checkbox"
                      name="service"
                      value={product}
                      defaultChecked={account?.services.includes(product)}
                    />
                  </label>
                </Card>
              );
            })}
          </fieldset>
          <SettingsFooter>
            {account && !account.needs_reauth ? (
              <Submit name="operation" value="reconnect" secondary>
                Reconnect Google
              </Submit>
            ) : null}
            <Submit>
              {account && !account.needs_reauth ? "Save services" : "Continue to Google"}{" "}
              <ArrowRight aria-hidden />
            </Submit>
          </SettingsFooter>
        </SettingsForm>
      )}
      <aside className="google-privacy">
        <LockKeyhole size={17} aria-hidden />
        <p>
          When connected, Sammy can search and read available files in enabled services and share results with
          the AI service for your request. Approve each file change and each Gmail search, read or send in chat.
          An admin can use the connected services and see their results.{" "}
          <Link className="text-link" href="/account/about/privacy">
            How Sammy handles Google data
          </Link>
        </p>
      </aside>
    </main>
  );
  return (
    <>
      {admin && <AdminProfileBanner profileName={targetProfile.name} />}
      {content}
    </>
  );
}
