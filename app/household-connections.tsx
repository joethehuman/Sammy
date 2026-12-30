import Link from "next/link";
import { ArrowUpRight, CheckCircle2, Circle, Plug, Route, Waypoints } from "lucide-react";
import { SettingsSection } from "../components/ui/settings-section";
import { accessFrom, controls, features } from "../lib/household-access";
import { householdAdminUrl } from "../lib/household-admin-url";
import { householdUrl } from "../lib/household-controls";
import type { HouseholdUsage } from "../lib/household-usage";
import type { HouseholdActor } from "../lib/household";
import type { OwnerSettings } from "../lib/household-settings";
import {
  inferenceRoute,
  modelJobs,
  modelNames,
  selectedModel,
  modelActivityKey,
  type ModelRole,
} from "../lib/household-models";
import { modelOptionAvailable } from "../lib/managed-config";
import { scopedDb } from "../lib/db-scope";
import { modelDescriptions } from "./settings-models";

type Person = { id: string; name: string; profile_slug: string | null };

export async function SetupGuide({
  settings,
  members,
  report,
}: {
  settings: OwnerSettings;
  members: Person[];
  report: Promise<HouseholdUsage>;
}) {
  const usage = (await report).usage;
  const reviewed = members.find((person) => usage.some((item) => item.id === person.id && item.reviewedChat));
  const first = members[0];
  const demo = process.env.SAMMY_LOCAL_DEMO === "1";
  const question = demo ? "Why does ice float?" : "Why can we see the Moon during the day?";
  const optional = features.filter((id) => !settings[`allow_${id}`] || !settings.services[id].ready);
  const firstReply = () => {
    if (reviewed) {
      const result = demo ? "simulated review" : "review";
      return [
        true,
        "Reviewed reply saved",
        `Both the question and final reply passed ${result} in ${reviewed.name}’s chat.`,
        householdUrl(reviewed),
      ] as const;
    }
    if (!settings.services.chat.ready) {
      return [
        false,
        "Set up chat before your first question",
        "Open Connections to see what’s missing for chat and family review.",
        householdAdminUrl("connections"),
      ] as const;
    }
    return [
      false,
      demo ? "Try the offline example" : "Try a question",
      first
        ? `Open ${first.name}’s chat. Try “${question}” This step needs both reviews to pass.`
        : "Add a profile first. Use fictional details for your first test.",
      first ? householdUrl(first) : "#profiles",
    ] as const;
  };
  const steps = [
    [
      Boolean(settings.confirmed_at),
      "Confirm household details",
      "Choose a time zone and the contact members will see.",
      householdAdminUrl("settings") + "#time-zone",
    ],
    [
      settings.services.chat.ready,
      demo ? "Inspect the simulated connection" : "Check chat and family review",
      "See the providers, payer and setup status before sending a message.",
      householdAdminUrl("connections"),
    ],
    [
      true,
      "Meet Sammy",
      "The default personality is ready. Preview a new house rule or keep the defaults.",
      householdAdminUrl("sammy"),
    ],
    [
      Boolean(first),
      first ? "Review profile settings" : "Add a profile",
      settings.services.automatic.ready
        ? "We recommend Automatic memory so Sammy can learn from conversation. Check parental controls before sharing the login."
        : "Set up a separate sign-in, choose memory and check parental controls before sharing the login.",
      first ? householdAdminUrl("controls", first.id) : "#profiles",
    ],
    firstReply(),
  ] as const;
  return (
    <SettingsSection id="setup" title="Getting started" icon={<Waypoints />}>
      <details
        open={!settings.confirmed_at || !first || !settings.services.chat.ready || !reviewed || demo}
        className="setup-guide"
      >
        <summary>{demo ? "Explore a fictional household" : "Set up your household"}</summary>
        <ol>
          {steps.map(([ready, label, help, href]) => (
            <li key={label}>
              {ready ? <CheckCircle2 aria-label="Set up" /> : <Circle aria-label="To try" />}
              <div>
                <Link className="text-link" href={href}>
                  {label}
                </Link>
                <p>{help}</p>
              </div>
            </li>
          ))}
        </ol>
        <p>
          Owners can open profiles, review conversations and use permitted connections. Explain this to members
          before collecting personal information.
        </p>
        {optional.length > 0 && (
          <p>Off or awaiting setup · {optional.map((id) => controls[id].label).join(", ")}</p>
        )}
      </details>
    </SettingsSection>
  );
}

type Activity = { provider: "openai" | "digitalocean"; model: string; last: Date };
async function recordedUsage(actor: HouseholdActor, profiles: Person[]) {
  const times = new Map<string, Date>();
  // Profile-scoped reads use the same owner policy as the usage dashboard.
  for (const profile of profiles) {
    const { rows } = await scopedDb(profile.id, actor.userId).query<Activity>(
      `SELECT provider,model,max(occurred_at) AS last FROM profile_usage_events
       WHERE profile_id=$1 AND kind='provider' AND provider IS NOT NULL AND model IS NOT NULL AND occurred_at>now()-interval '31 days' GROUP BY provider,model`,
      [profile.id],
    );
    for (const item of rows) {
      const key = modelActivityKey(item.provider, item.model);
      const old = times.get(key);
      if (!old || old < item.last) times.set(key, item.last);
    }
  }
  return times;
}

export async function Connections({
  actor,
  settings,
  members,
}: {
  actor: HouseholdActor;
  settings: OwnerSettings;
  members: Person[];
}) {
  const { services, models } = settings;
  const active = accessFrom(settings);
  const demo = process.env.SAMMY_LOCAL_DEMO === "1";
  const times = await recordedUsage(actor, members);
  const dates = new Intl.DateTimeFormat("en-US", {
    timeZone: settings.time_zone,
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <>
      <h1>Connections</h1>
      <p className="settings-intro">
        {demo
          ? "This demo uses simulated responses and review. It cannot contact providers."
          : "This page checks the web server’s settings without sending test requests. Configured services may still need provider approval or quota. Check a separate worker where it runs."}
      </p>
      <div className="settings-stack">
        <SettingsSection id="routes" title="Who answers and reviews" icon={<Route />}>
          <p>
            {services.chat.ready
              ? demo
                ? "Simulated chat and review are available."
                : "Chat and review are configured."
              : "Chat needs setup. " + services.chat.needs.join(", ") + "."}{" "}
            Change the choices in{" "}
            <Link className="text-link" href={householdAdminUrl("models")}>
              Models
            </Link>
            .
          </p>
          <p>
            Answering models receive the question, instructions, relevant profile details, conversation and
            permitted tool results. Reviewers receive the material they check. Usage below covers the last 31
            days in {settings.time_zone} and can be shared by several jobs. Past activity does not verify a
            current connection. A configured model still needs the optional services listed below for some jobs.
          </p>
          <ul className="connection-list">
            {(Object.keys(modelJobs) as ModelRole[]).map((role) => {
              const model = selectedModel(models, role);
              const route = model ? inferenceRoute(model) : undefined;
              const providerLabel = route?.provider === "openai" ? "OpenAI Direct" : "DigitalOcean";
              const configured =
                role === "project" ? services.workspace.ready : model && modelOptionAvailable(role, model);
              const when = route && times.get(modelActivityKey(route.provider, route.model));
              return (
                <li key={role}>
                  <div>
                    <strong>{modelJobs[role].label}</strong>
                    <p>
                      {role === "imageEdit"
                        ? "Receives the selected photo and edits requested."
                        : modelDescriptions[role]}
                    </p>
                  </div>
                  <div>
                    <strong>{model ? modelNames[model] : "Saved choice no longer supported"}</strong>
                    <p>
                      {!model
                        ? "Choose a replacement in Models."
                        : demo
                          ? "Example only"
                          : (configured ? "Configured" : "Setup required") + " · " + providerLabel}
                      {model && role === "project" && " · Computer on DigitalOcean"}
                    </p>
                    {model && (
                      <small>
                        {when ? "Last recorded model use " + dates.format(when) : "No recent recorded use"}
                      </small>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <p>
            OpenAI Direct bills the OpenAI account, including for a project running on a DigitalOcean computer.
            Billing imports use separate credentials. They do not supply inference access or cap charges.
          </p>
        </SettingsSection>
        <SettingsSection id="services" title="Tools & optional services" icon={<Plug />}>
          <p>
            Give the operator the missing setting names below. Keep keys in the deployment’s secret store. A
            configured service also needs permission under{" "}
            <Link className="text-link" href={householdAdminUrl("settings") + "#tools"}>
              Household tools
            </Link>{" "}
            and{" "}
            <Link className="text-link" href={householdAdminUrl("controls")}>
              Parental controls
            </Link>
            .
          </p>
          <ul className="connection-list">
            {features.map((id) => (
              <li key={id}>
                <div>
                  <strong>{controls[id].label}</strong>
                  <p>{controls[id].detail}</p>
                </div>
                <div>
                  <strong>
                    {!services[id].ready
                      ? "Setup required"
                      : active[id]
                        ? "Allowed by household"
                        : "Off for everyone"}
                  </strong>
                  <p>{services[id].ready ? "Configured" : services[id].needs.join(", ")}</p>
                </div>
              </li>
            ))}
          </ul>
          <p>
            Private storage ·{" "}
            {services.storage.ready
              ? "Configured. Verify private access and backup recovery separately."
              : services.storage.needs.join(", ")}
          </p>
          <p>
            Save web images · {services.webImages.ready ? "Configured" : services.webImages.needs.join(", ")}
          </p>
          <p>
            Generative photo edits · {services.photo.ready ? "Configured" : services.photo.needs.join(", ")}
          </p>
          <p>On-request memory · {services.memory.ready ? "Configured" : services.memory.needs.join(", ")}</p>
          <p>
            Automatic memory · {services.automatic.ready ? "Configured" : services.automatic.needs.join(", ")}
          </p>
          <p>New pairing · {services.pairing.ready ? "Configured" : services.pairing.needs.join(", ")}</p>
          <p>
            Voice uses OpenAI Direct. Handheld notes reach your server while recording. By default, OpenAI
            receives them after release. Live calls send audio continuously. Browser dictation sends a stopped
            recording.
          </p>
          {services.devices.ready && (
            <p>
              Early note transcription ·{" "}
              {services.streamNotes.ready
                ? "Available. For quicker replies, choose Transcribe notes while recording in the rules for each profile with handheld voice. OpenAI can receive audio even if the note is canceled."
                : "To offer this option, the operator must set SAMMY_NOTE_TRANSCRIPTION=live on the web service and restart it."}
            </p>
          )}
          <Link className="inline-link" href="/account/about/privacy">
            How household data is used <ArrowUpRight aria-hidden size={16} />
          </Link>
        </SettingsSection>
      </div>
    </>
  );
}
