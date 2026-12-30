import { randomUUID } from "node:crypto";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { ArrowUpRight, Clock3, History, KeyRound, LifeBuoy, Plug, Shield, Sparkles } from "lucide-react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { ModelsAndTools } from "./household-connections";
import { TimeZoneField } from "./household-fields";
import { accessFrom, memoryChoice, profileChoices } from "../lib/household-access";
import { readOwnerSettings, profileRules, type OwnerSettings } from "../lib/household-settings";
import type { HouseholdActor } from "../lib/household";
import { scopedDb } from "../lib/db-scope";
import { householdUrl } from "../lib/household-controls";
import { readHouseholdUsage, type HouseholdUsage } from "../lib/household-usage";
import { ownerPasswordMin, ownerPasswordMax } from "../lib/owner-password";
import type { HouseholdProfile } from "./household-panels";
import {
  changeOwnerPassword,
  removeBillingConnection,
  saveBillingConnection,
  saveTimeZone,
  saveMemberHelp,
  saveProfileRules,
  saveReplyRetention,
} from "./household-admin-actions";
import { editableInstructions } from "../lib/owner-instructions";
import { InstructionEditor } from "./instruction-editor";
import { ReplyRetention } from "./reply-retention";
import { ProfileRules } from "./profile-rules";
import { CreateProfile } from "./profile-controls";
import { ProfilePicture } from "./profile-picture";
import { SettingsDisclosure, SettingsSection } from "../components/ui/settings-section";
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
  if (section === "models")
    return <ModelsAndTools actor={actor} settings={settings} ruleProfile={ruleProfile} />;
  if (section === "settings")
    return (
      <>
        <h1>Household settings</h1>
        <HouseholdSettings
          actor={actor}
          settings={settings}
          data={await readHouseholdUsage(actor, [])}
          billingNotice={notice}
        />
      </>
    );
  const profiles = await adminProfiles(actor);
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
      {!settings.services.chat.ready && (
        <p className="notice">
          Chat and review need setup.{" "}
          <Link className="text-link" href={householdAdminUrl("models") + "#services"}>
            Check Models &amp; tools
          </Link>
        </p>
      )}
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
                    <Link href={householdUrl(profile)} aria-label={`Open chat for ${profile.name}`}>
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

async function GuidancePanel({ actor, selected }: { actor: HouseholdActor; selected?: AdminProfile }) {
  const profile = selected?.id ?? null;
  const instructions = await editableInstructions(actor, profile);
  const editor = (
    <InstructionEditor key={profile ?? "household"} name={selected?.name} profile={profile} {...instructions} />
  );
  return selected ? (
    <SettingsDisclosure
      id="guidance"
      title="Custom instructions"
      icon={<Sparkles />}
      status={instructions.active ? "For " + selected.name : "Household instructions only"}
    >
      {editor}
    </SettingsDisclosure>
  ) : (
    <SettingsSection id="personality" title="Custom instructions" icon={<Sparkles />}>
      {editor}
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
            <input type="hidden" name="profile" value={selected.id} />
            <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
            <input type="hidden" name="rulesRevision" value={preference.rules_revision} />
            <ProfileRules
              key={preference.rules_revision}
              profileId={selected.id}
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
        <>
          <GuidancePanel key={selected.id} actor={actor} selected={selected} />
          <SettingsSection id="reply-review" title="Removed & rephrased replies" icon={<History />}>
            <div className="review-links">
              <Button asChild variant="outline">
                <Link href={replyReviewUrl(selected.id)} prefetch={false}>
                  Review replies for {selected.name} <ArrowUpRight aria-hidden />
                </Link>
              </Button>
              <Link className="text-link small" href={householdAdminUrl("settings") + "#retention"}>
                {settings.reply_review_days
                  ? "Kept for " + settings.reply_review_days + " days"
                  : "History off"}{" "}
                · Change for everyone
              </Link>
            </div>
          </SettingsSection>
        </>
      )}
    </div>
  );
}

function HouseholdSettings({
  actor,
  data,
  billingNotice,
  settings,
}: {
  actor: HouseholdActor;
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
      <GuidancePanel actor={actor} />
      <SettingsDisclosure
        id="retention"
        title="Removed reply history"
        icon={<History />}
        status={"All profiles · " + (settings.reply_review_days ? settings.reply_review_days + " days" : "Off")}
      >
        <SettingsForm
          success="Review history saved for all profiles."
          action={saveReplyRetention}
          className="form-stack household-rules"
        >
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <ReplyRetention key={settings.reply_review_days} current={settings.reply_review_days} />
        </SettingsForm>
      </SettingsDisclosure>
      <SettingsDisclosure
        title="Household time zone"
        status={settings.time_zone}
        id="time-zone"
        icon={<Clock3 />}
      >
        <SettingsForm success="Time zone saved." action={saveTimeZone} className="form-stack household-rules">
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <TimeZoneField key={settings.time_zone} initial={settings.time_zone} zones={zones} />
          <SettingsSave>{settings.confirmed_at ? "Save time zone" : "Confirm time zone"}</SettingsSave>
        </SettingsForm>
      </SettingsDisclosure>
      <SettingsDisclosure
        title="Help for members"
        status="Optional · Signed in only"
        id="help"
        icon={<LifeBuoy />}
      >
        <SettingsForm
          success="Member help saved."
          action={saveMemberHelp}
          className="form-stack household-rules"
        >
          <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
          <div className="settings-fields">
            <label>
              Household name
              <Input name="displayName" defaultValue={settings.display_name ?? ""} maxLength={64} />
            </label>
            <label>
              Who to ask for help
              <Input
                name="contact"
                defaultValue={settings.support_contact ?? ""}
                maxLength={160}
                placeholder="Name or contact details"
              />
            </label>
          </div>
          <label>
            Privacy link
            <Input
              name="privacyUrl"
              type="url"
              defaultValue={settings.privacy_url ?? ""}
              maxLength={512}
              placeholder="https://example.org/privacy"
            />
          </label>
          <div className="guidance-controls">
            <Link className="text-link small" href="/account/about/privacy">
              View saved help
            </Link>
            <SettingsSave>Save member help</SettingsSave>
          </div>
        </SettingsForm>
      </SettingsDisclosure>
      <SettingsDisclosure
        status={billingNotice || data.billing.filter((source) => source.configured).length + " connected"}
        title="Billing connections"
        icon={<Plug />}
        id="billing"
      >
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
      </SettingsDisclosure>
      <SettingsDisclosure title="Admin password" id="security" icon={<KeyRound />}>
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
      </SettingsDisclosure>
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
