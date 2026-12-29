import { randomUUID } from "node:crypto";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { ArrowUpRight, Clock3, History, KeyRound, Plug, Settings2, Shield, Sparkles } from "lucide-react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { Connections, SetupGuide } from "./household-connections";
import { HouseholdTools, TimeZoneField } from "./household-fields";
import { accessFrom, memoryChoice, profileChoices } from "../lib/household-access";
import { readOwnerSettings, profileRules, type OwnerSettings } from "../lib/household-settings";
import type { HouseholdActor } from "../lib/household";
import { scopedDb } from "../lib/db-scope";
import { householdUrl } from "../lib/household-controls";
import { readHouseholdUsage, type HouseholdUsage } from "../lib/household-usage";
import {
  imageModelChoices,
  modelJobs,
  modelNames,
  selectedImageChoice,
  selectedModel,
} from "../lib/household-models";
import { modelOptionAvailable } from "../lib/managed-config";
import { ownerPasswordMin, ownerPasswordMax } from "../lib/owner-password";
import type { HouseholdProfile } from "./household-panels";
import {
  changeOwnerPassword,
  saveHouseholdModels,
  removeBillingConnection,
  saveBillingConnection,
  saveHouseholdDetails,
  saveHouseholdTools,
  saveProfileRules,
  saveReplyRetention,
} from "./household-admin-actions";
import { instructionHistory } from "../lib/owner-instructions";
import { InstructionEditor } from "./instruction-editor";
import { ReplyRetention } from "./reply-retention";
import { ProfileRules } from "./profile-rules";
import { CreateProfile } from "./profile-controls";
import { ProfilePicture } from "./profile-picture";
import { SettingsSection } from "../components/ui/settings-section";
import { modelDescriptions, modelGroups, type ModelJob } from "./settings-models";
import { modelRateHint, ratesChecked } from "../lib/usage-pricing";
import { ModelSelect } from "./model-select";
import { SettingsForm, SettingsSave } from "./settings-form";
import { ConfirmDisconnect } from "./confirm-disconnect";
import { householdAdminUrl, replyReviewUrl, type HouseholdSection } from "../lib/household-admin-url";
import { HouseholdNavigation, ProfilePicker } from "./household-navigation";
import { LoadingStatus } from "./workspace-loading";
import { UsageChart } from "./usage-chart";

const providerNames = { digitalocean: "DigitalOcean", openai: "OpenAI" } as const;
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type AdminProfile = Pick<
  HouseholdProfile,
  "id" | "name" | "profile_slug" | "review_name" | "color" | "picture_version"
>;

export async function adminProfiles(actor: HouseholdActor) {
  if (actor.role !== "owner") throw new Error("Household admin required");
  return (
    await scopedDb("", actor.userId).query<AdminProfile>(
      `SELECT id, name, profile_slug, profile_slug IS DISTINCT FROM public.sammy_profile_slug(name) AS review_name,
            color, picture_version FROM profiles WHERE household_id=$1 ORDER BY name,id`,
      [actor.householdId],
    )
  ).rows;
}

export async function HouseholdAdmin({
  actor,
  section,
  ruleProfile,
  notice,
}: {
  actor: HouseholdActor;
  section: HouseholdSection;
  ruleProfile?: string;
  notice?: string;
}) {
  if (actor.role !== "owner") throw new Error("Household admin required");
  const settings = await readOwnerSettings(actor);
  if (!settings) throw new Error("Household settings unavailable.");
  if (section === "sammy") {
    return (
      <>
        <h1>Sammy</h1>
        <div className="settings-stack">
          <GuidancePanel actor={actor} settings={settings} />
        </div>
        <p className="small muted">
          For one person, add extra guidance under{" "}
          <Link className="text-link" href={householdAdminUrl("controls") + "#guidance"}>
            Parental controls
          </Link>
          . Choose a voice and avatar in their profile settings.
        </p>
      </>
    );
  }
  if (section === "models") return <HouseholdModels settings={settings} />;
  if (section === "settings")
    return (
      <>
        <h1>Household settings</h1>
        <HouseholdSettings
          settings={settings}
          data={await readHouseholdUsage(actor, [])}
          billingNotice={notice}
        />
      </>
    );
  const profiles = await adminProfiles(actor);
  if (section === "connections") return <Connections settings={settings} actor={actor} members={profiles} />;
  if (section === "controls") {
    const selected =
      ruleProfile === undefined ? profiles[0] : profiles.find((profile) => profile.id === ruleProfile);
    return (
      <>
        <div className="settings-title">
          <h1>Parental controls</h1>
          <ProfilePicker
            selected={selected}
            scroll={false}
            profiles={profiles.map((p) => ({ ...p, href: householdAdminUrl("controls", p.id) }))}
          />
        </div>
        <ParentalControls settings={settings} actor={actor} profiles={profiles} selected={selected} />
      </>
    );
  }
  return (
    <>
      <h1>Household overview</h1>
      <HouseholdOverview settings={settings} profiles={profiles} usage={readHouseholdUsage(actor, profiles)} />
    </>
  );
}

export function HouseholdLayout({
  navigation = <HouseholdNavigation />,
  children,
}: {
  navigation?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="workspace household-workspace settings-layout">
      <header className="app-header">{navigation}</header>
      <main className="household-main" id="workspace">
        <div className="settings-content">{children}</div>
      </main>
    </div>
  );
}

function HouseholdOverview({
  profiles,
  usage,
  settings,
}: {
  settings: OwnerSettings;
  profiles: AdminProfile[];
  usage: Promise<HouseholdUsage>;
}) {
  return (
    <div className="settings-stack">
      <Suspense fallback={<LoadingStatus>Checking setup…</LoadingStatus>}>
        <SetupGuide members={profiles} settings={settings} report={usage} />
      </Suspense>
      <Card asChild>
        <section className="section-panel" id="profiles">
          <div className="usage-heading">
            <div>
              <h2 tabIndex={-1}>Profiles</h2>
              <span className="muted small">Activity over the last 7 days</span>
            </div>
            <CreateProfile
              zone={settings.time_zone}
              requestId={randomUUID()}
              revision={settings.settings_revision}
              household={accessFrom(settings)}
              services={settings.services}
            />
          </div>
          <ul className="household-profiles">
            {profiles.map((profile) => (
              <li key={profile.id}>
                <div className="household-profile-row">
                  <ProfilePicture {...profile} version={profile.picture_version} size={40} />
                  <div className="household-profile-label">
                    <strong>{profile.name}</strong>
                    {profile.review_name && <span>Review name in profile settings</span>}
                    <Suspense fallback={<span aria-busy="true">Loading activity…</span>}>
                      <ProfileActivity id={profile.id} report={usage} />
                    </Suspense>
                  </div>
                </div>
                <div className="household-profile-actions">
                  <Button asChild variant="link" size="sm">
                    <Link href={householdUrl(profile)} aria-label={`Open ${profile.name}’s chat`}>
                      Open chat
                    </Link>
                  </Button>
                  <Button asChild variant="outline" size="sm">
                    <Link href={householdUrl(profile, "manage")} aria-label={`Manage ${profile.name} profile`}>
                      Manage
                    </Link>
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {!profiles.length && <p className="muted">Add a profile to get started.</p>}
        </section>
      </Card>
      <Suspense fallback={<LoadingStatus>Loading provider spend…</LoadingStatus>}>
        <ProviderSpend report={usage} />
      </Suspense>
      <Suspense fallback={<LoadingStatus>Loading activity chart…</LoadingStatus>}>
        <ActivityChart report={usage} />
      </Suspense>
    </div>
  );
}

async function ProfileActivity({ id, report }: { id: string; report: Promise<HouseholdUsage> }) {
  const data = await report;
  const usage = data.usage.find((entry) => entry.id === id);
  const active = usage?.days.slice(-7).filter((day) => day.messages).length ?? 0;
  const messages = usage?.days.slice(-7).reduce((sum, day) => sum + day.messages, 0) ?? 0;
  return (
    <>
      <span>{usage?.paired ? "Device paired" : "No device"}</span>
      <span className="profile-activity">
        <span>
          {messages} {messages === 1 ? "message" : "messages"} · {active} active {active === 1 ? "day" : "days"}
        </span>
        <span>
          {!!usage?.conversations && (
            <>
              {usage.conversations} active {usage.conversations === 1 ? "chat" : "chats"} ·{" "}
            </>
          )}
          {usage?.saved ?? 0} saved
        </span>
      </span>
    </>
  );
}

async function ActivityChart({ report }: { report: Promise<HouseholdUsage> }) {
  return <UsageChart data={await report} />;
}

async function ProviderSpend({ report }: { report: Promise<HouseholdUsage> }) {
  const data = await report;
  const billingMonth = data.billingToday.slice(0, 7);
  return (
    <Card asChild>
      <section className="section-panel" id="spend">
        <div className="usage-heading">
          <div>
            <h2 tabIndex={-1}>Provider spend</h2>
            <span className="muted small">Month to date · UTC billing dates</span>
          </div>
        </div>
        <ul className="billing-list">
          {data.billing.map((source) => {
            const rows = Object.entries(source.daily).filter(([date]) => date.startsWith(billingMonth + "-"));
            const amount =
              source.configured && rows.length
                ? money.format(rows.reduce((sum, [, value]) => sum + value, 0))
                : "—";
            return (
              <li key={source.provider}>
                <span>
                  <strong>{providerNames[source.provider]}</strong>
                  <small>{source.configured ? source.scope : "Not connected"}</small>
                </span>
                <strong>{amount}</strong>
              </li>
            );
          })}
        </ul>
        <Link href={householdAdminUrl("settings") + "#billing"} className="inline-link">
          Billing connections <ArrowUpRight size={15} />
        </Link>
      </section>
    </Card>
  );
}

async function GuidancePanel({
  actor,
  selected,
  settings,
  rulesRevision,
}: {
  actor: HouseholdActor;
  selected?: AdminProfile;
  settings: OwnerSettings;
  rulesRevision?: number;
}) {
  const profile = selected?.id ?? null;
  const history = await instructionHistory(actor, profile);
  // Invalidate an example when its saved permissions or service setup change.
  // Leave the editor itself mounted so the owner can keep working on a draft.
  const previewContext = JSON.stringify([
    rulesRevision,
    accessFrom(settings),
    Object.values(settings.services).map((service) => service.ready),
  ]);
  return (
    <SettingsSection
      id={selected ? "guidance" : "personality"}
      title={selected ? "Personal instructions" : "Personality & instructions"}
      icon={<Sparkles />}
    >
      <InstructionEditor
        key={String(profile) + "/" + (history.versions[0]?.revision ?? 0)}
        name={selected?.name}
        profile={profile}
        history={history}
        previewContext={previewContext}
        zone={settings.time_zone}
      />
    </SettingsSection>
  );
}

async function ParentalControls({
  actor,
  profiles,
  selected,
  settings,
}: {
  actor: HouseholdActor;
  profiles: AdminProfile[];
  selected?: AdminProfile;
  settings: OwnerSettings;
}) {
  const preference = selected ? await profileRules(actor, selected.id) : undefined;
  return (
    <div className="settings-stack">
      <SettingsSection
        id="rules"
        title={selected ? `Rules for ${selected.name}` : "Profile rules"}
        icon={<Shield />}
      >
        {!selected || !preference ? (
          <p className="muted">
            {profiles.length ? "Choose a profile to view its rules." : "Add a profile to set its rules."}
          </p>
        ) : (
          <SettingsForm
            success={`Rules saved for ${selected.name}.`}
            className="form-stack household-rules"
            action={saveProfileRules}
            key={selected.id}
          >
            <p className="muted small">These rules apply in the web app and on paired handheld devices.</p>
            <input type="hidden" name="profile" value={selected.id} />
            <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
            <input type="hidden" name="rulesRevision" value={preference.rules_revision} />
            <ProfileRules
              key={preference.rules_revision}
              household={accessFrom(settings)}
              profile={profileChoices(preference)}
              services={settings.services}
              streamNotes={preference.stream_notes}
              name={selected.name}
              zone={settings.time_zone}
              memory={memoryChoice(preference)}
              start={preference.quiet_start?.slice(0, 5)}
              end={preference.quiet_end?.slice(0, 5)}
            />
          </SettingsForm>
        )}
      </SettingsSection>
      {selected && preference && (
        <GuidancePanel
          actor={actor}
          selected={selected}
          settings={settings}
          rulesRevision={preference.rules_revision}
        />
      )}
      <SettingsSection id="reply-review" title="Reply review" icon={<History />}>
        <p>
          Sammy’s family rules apply before answering. A second check follows ordinary answers as they appear or
          play. It can withdraw text or stop playback. Someone may already have seen or heard part of the
          answer. If this check is unavailable, an ordinary reply can stay visible.
        </p>
        <p>
          Files, previews, saved creations and new memories require approval first. Your message has a separate
          display check.
        </p>
        <p>
          Only owners can inspect saved questions and the original wording of eligible removed or rephrased
          answers. Some private or incomplete turns have no record. Feedback does not retrain Sammy or change
          these rules.
        </p>
        <SettingsForm
          success="Review history saved for all profiles."
          action={saveReplyRetention}
          className="form-stack household-rules"
        >
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <ReplyRetention key={settings.reply_review_days} current={settings.reply_review_days} />
        </SettingsForm>
        {selected && preference && (
          <nav className="review-links" aria-label="Family review">
            <Button asChild variant="outline">
              <Link href={replyReviewUrl(selected.id)} prefetch={false}>
                Review history <ArrowUpRight aria-hidden />
              </Link>
            </Button>
            <Link
              className="text-link text-sm"
              href={replyReviewUrl(selected.id) + "&instructions=1"}
              prefetch={false}
            >
              Review instructions
            </Link>
          </nav>
        )}
      </SettingsSection>
    </div>
  );
}

function HouseholdSettings({
  data,
  billingNotice,
  settings,
}: {
  data: HouseholdUsage;
  billingNotice?: string;
  settings: OwnerSettings;
}) {
  const zones = Array.from(new Set(["UTC", settings.time_zone, ...Intl.supportedValuesOf("timeZone")]));
  const dates = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: settings.time_zone,
  });
  return (
    <div className="settings-stack admin-preferences">
      <SettingsSection title="Household details" id="time-zone" icon={<Clock3 />}>
        <SettingsForm
          success="Household details saved."
          action={saveHouseholdDetails}
          className="form-stack household-rules"
        >
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <TimeZoneField key={settings.time_zone} initial={settings.time_zone} zones={zones} />
          <p>
            The following fields are optional. Signed-in members see them in About. They stay hidden before
            sign-in and are left out of Sammy’s instructions.
          </p>
          <div className="settings-fields">
            <label>
              Household or operator name
              <Input name="displayName" defaultValue={settings.display_name ?? ""} maxLength={64} />
            </label>
            <label>
              Help contact
              <Input
                name="contact"
                defaultValue={settings.support_contact ?? ""}
                maxLength={160}
                placeholder="Who to ask for help"
              />
            </label>
          </div>
          <label>
            Privacy information link
            <Input
              name="privacyUrl"
              type="url"
              defaultValue={settings.privacy_url ?? ""}
              maxLength={512}
              placeholder="https://example.org/privacy"
            />
          </label>
          <SettingsSave>
            {settings.confirmed_at ? "Save household details" : "Confirm household details"}
          </SettingsSave>
        </SettingsForm>
      </SettingsSection>
      <SettingsSection title="Household tools" id="tools" icon={<Settings2 />}>
        <SettingsForm
          action={saveHouseholdTools}
          success="Household tools saved."
          className="form-stack household-rules"
        >
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <HouseholdTools
            key={JSON.stringify(accessFrom(settings))}
            initial={accessFrom(settings)}
            services={settings.services}
          />
        </SettingsForm>
      </SettingsSection>
      <SettingsSection title="Billing connections" icon={<Plug />} id="billing">
        {billingNotice && (
          <p className="notice" role="status">
            {billingNotice}
          </p>
        )}
        {process.env.SAMMY_LOCAL_DEMO === "1" ? (
          <p>
            Billing connections are disabled in the offline demo. Keep real credentials out of this household.
          </p>
        ) : (
          <>
            <p className="muted small">Keys are encrypted when saved and cannot be viewed again.</p>
            {data.billing.map((source) => (
              <BillingConnection key={source.provider} source={source} dates={dates} />
            ))}
          </>
        )}
      </SettingsSection>
      <SettingsSection title="Admin password" id="security" icon={<KeyRound />}>
        <SettingsForm
          success="Admin password changed."
          action={changeOwnerPassword}
          className="form-stack household-rules"
        >
          <p>Changing your password signs you out of every browser, including this one.</p>
          <label>
            Current password
            <Input type="password" name="currentPassword" autoComplete="current-password" required />
          </label>
          <label>
            New password
            <Input
              type="password"
              name="newPassword"
              autoComplete="new-password"
              minLength={ownerPasswordMin}
              maxLength={ownerPasswordMax}
              required
            />
            <small>
              Use {ownerPasswordMin}–{ownerPasswordMax} characters.
            </small>
          </label>
          <label>
            Confirm new password
            <Input type="password" name="confirmPassword" autoComplete="new-password" required />
          </label>
          <SettingsSave>Change my password</SettingsSave>
        </SettingsForm>
      </SettingsSection>
    </div>
  );
}

function BillingConnection({
  source,
  dates,
}: {
  source: HouseholdUsage["billing"][number];
  dates: Intl.DateTimeFormat;
}) {
  const name = providerNames[source.provider];
  const openai = source.provider === "openai";
  const status = !source.configured
    ? "Not connected"
    : source.failed
      ? "Sync failed"
      : source.synced
        ? "Connected"
        : "Awaiting first sync";
  return (
    <div className="billing-connection">
      <div className="usage-heading">
        <h3>{name}</h3>
        <span className="small">{status}</span>
      </div>
      {source.synced && source.configured && (
        <p className="muted small">Last synced {dates.format(new Date(source.synced))}</p>
      )}
      {source.managed ? (
        <p className="muted small">Managed in deployment settings.</p>
      ) : (
        <details className="billing-details">
          <summary>
            {source.configured ? "Manage" : "Connect"} {name}
          </summary>
          <SettingsForm
            action={saveBillingConnection.bind(null, source.provider)}
            pendingLabel="Syncing…"
            success="Billing connection saved and synced."
          >
            <label>
              {openai ? "Organization Admin API key" : "Personal access token"}
              <Input
                name="key"
                type="password"
                required
                maxLength={512}
                autoComplete="new-password"
                spellCheck={false}
              />
              <small>
                {openai ? (
                  <>
                    Create a key in{" "}
                    <a href="https://platform.openai.com/settings/organization/admin-keys">OpenAI Admin keys</a>
                    . This credential grants organization administration access.
                  </>
                ) : (
                  <>
                    Create a token in{" "}
                    <a href="https://cloud.digitalocean.com/account/api/tokens">DigitalOcean API settings</a>{" "}
                    with the <code>billing:read</code> scope.
                  </>
                )}
              </small>
            </label>
            <label>
              {openai ? "API project ID" : "Billing account URN"}
              <Input
                name="target"
                required
                maxLength={133}
                defaultValue={source.target}
                placeholder={openai ? "proj_…" : "do:team:…"}
                autoComplete="off"
                spellCheck={false}
              />
              {!openai && (
                <small>
                  Use <code>do:team:</code> or <code>do:teamgroup:</code> followed by the account UUID.
                </small>
              )}
            </label>
            {!openai && (
              <label>
                Billing scope
                <Input
                  name="scope"
                  required
                  maxLength={2400}
                  defaultValue={source.billingScope}
                  autoComplete="off"
                />
                <small>
                  Enter exact Billing Insights labels separated by commas, or <code>entire-account</code> for a
                  dedicated account.
                </small>
              </label>
            )}
            <SettingsSave>{source.configured ? "Replace key and sync" : "Save and sync"}</SettingsSave>
          </SettingsForm>
          {source.configured && (
            <ConfirmDisconnect
              label={"Disconnect " + name}
              title={`Disconnect ${name} billing?`}
              description="Sammy will remove this billing connection and its synced totals. Your provider account stays open."
              action={removeBillingConnection.bind(null, source.provider)}
            />
          )}
        </details>
      )}
    </div>
  );
}

function HouseholdModels({ settings }: { settings: OwnerSettings }) {
  const { models } = settings;
  const imageChoice = selectedImageChoice(models);

  function options(role: ModelJob) {
    if (role === "image")
      return imageModelChoices
        .filter((choice) => !choice.legacy || choice.value === imageChoice)
        .map((choice) => {
          const disabled =
            !modelOptionAvailable("image", choice.image) ||
            (choice.imageEdit !== selectedModel(models, "imageEdit") &&
              !modelOptionAvailable("imageEdit", choice.imageEdit));
          const canEdit = modelOptionAvailable("imageEdit", choice.imageEdit);
          return {
            value: choice.value,
            disabled,
            label: choice.label + (disabled ? " (setup required)" : canEdit ? "" : " (connect OpenAI to edit)"),
          };
        });
    return modelJobs[role].options.map((value) => {
      const disabled = !modelOptionAvailable(role, value);
      return {
        value,
        disabled,
        rate: modelRateHint(value),
        label: modelNames[value] + (disabled ? " (setup required)" : ""),
      };
    });
  }

  return (
    <>
      <h1>Household models</h1>
      <p className="settings-intro">
        Choose a model for each job in your household. New work uses your saved choices. A project step already
        in progress keeps its model. You can leave unused jobs unchanged. See{" "}
        <Link className="text-link" href={householdAdminUrl("connections")}>
          Connections
        </Link>{" "}
        for data use, billing and service requirements.
      </p>
      <p className="small muted">
        Text examples use one standard call with 10,000 input and 500 output tokens at public rates checked{" "}
        {ratesChecked}. Actual costs depend on usage. One request can include several calls, tools, images,
        audio or a project computer.
      </p>
      <SettingsForm
        action={saveHouseholdModels}
        success="Household models saved."
        className="form-stack model-settings"
      >
        <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
        {modelGroups.map((group) => (
          <section id={group.id} key={group.id} className="model-group">
            <h2 tabIndex={-1}>{group.label}</h2>
            {group.jobs.map((role) => {
              const initial = role === "image" ? imageChoice : selectedModel(models, role);
              return (
                <ModelSelect
                  key={role + initial}
                  name={role === "image" ? "image-model" : role}
                  label={modelJobs[role].label}
                  description={modelDescriptions[role]}
                  options={options(role)}
                  initial={initial ?? ""}
                />
              );
            })}
          </section>
        ))}
        <p className="muted small">
          OpenAI Direct uses your OpenAI account and is billed separately. Choices marked “setup required” need
          a provider connection or project configuration.
        </p>
        <SettingsSave>Save household models</SettingsSave>
      </SettingsForm>
      <Link className="inline-link settings-related" href="/account/household/reviews">
        Project review history <ArrowUpRight size={16} aria-hidden />
      </Link>
    </>
  );
}
