import type { ConversationMode } from "../lib/conversation-mode";
import Link from "next/link";
import { Suspense } from "react";
import {
  Archive,
  Cable,
  CircleUserRound,
  BookMarked,
  MapPin,
  Mic,
  Radio,
  Settings2,
  ShieldQuestionMark,
  KeyRound,
  Trash2,
} from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { SettingsSection as Section } from "../components/ui/settings-section";
import { memoryOverview } from "../lib/memory-store";
import { MemoryBrowser } from "./memory-browser";
import { workspaceNotice } from "../lib/workspace-notices";
import { noteDisclosure } from "../lib/note-disclosure";
import { householdAdminUrl } from "../lib/household-admin-url";
import { householdUrl } from "../lib/household-controls";
import { devicePairingEnabled, listOwnerVoiceBindings } from "../lib/pairing";
import { profileSettings } from "../lib/profile-account";
import type { AvatarPreset, VoicePreset } from "../lib/voice-presets";
import type { WeatherCity } from "../lib/weather-location";
import { WeatherLocationFields } from "./weather-location-fields";
import { saveProfile, saveWeatherCity } from "./actions";
import { deleteMemory, findMemories, resumeMemory, showMemoryOrigins, updateMemory } from "./content-actions";
import { approveDevicePairing, renameDeviceBinding, revokeDeviceBinding } from "./pairing-actions";
import { updateCredentials } from "./profile-actions";
import { CopyProfileLink, DeleteProfile, ProfileIdentity } from "./profile-controls";
import { AvatarOptions } from "./avatar-options";
import { SettingsForm, SettingsSave } from "./settings-form";
import { ConfirmDisconnect } from "./confirm-disconnect";
import { SammyVoice } from "./sammy-voice";
import { ProfileNavigation } from "./household-navigation";
import { LoadingStatus } from "./workspace-loading";

export type HouseholdProfile = {
  view_version: string;
  id: string;
  name: string;
  color: string;
  picture_version: string | null;
  review_name: boolean;
  profile_slug: string | null;
  allow_auto_memory: boolean;
  memory_enabled: boolean;
  allow_location: boolean;
  allow_weather: boolean;
  allow_devices: boolean;
  allow_dictation: boolean;
  allow_google: boolean;
  allow_workspace: boolean;
  google_linked: boolean;
  chat_ready: boolean;
  toolAvailability: ReturnType<typeof import("../lib/family-content").profileToolAvailability>;
  allow_web: boolean;
  allow_images: boolean;
  time_zone: string;
  weather_units: string;
  location_revision: number;
  stream_notes: boolean;
  use_current_location: boolean;
  weather_default_city: WeatherCity | null;
  avatar_preset: AvatarPreset;
  voice_preset: VoicePreset;
  voice_speed: number;
  conversation_mode: ConversationMode;
  alternate_voice: VoicePreset;
};
type PersonProps = { userId: string; profile: HouseholdProfile };

function Fields({ profile, id }: { profile: string; id?: string }) {
  return (
    <>
      <input type="hidden" name="profile" value={profile} />
      {id && <input type="hidden" name="id" value={id} />}
    </>
  );
}

async function MemoryPanel({ userId, profile }: PersonProps) {
  const facts = await memoryOverview(profile.id, userId);
  return (
    <MemoryBrowser
      editable={profile.memory_enabled}
      key={profile.id + String(profile.memory_enabled) + (facts[0]?.profile_revision ?? 0)}
      profile={profile.id}
      zone={profile.time_zone}
      overview={facts}
      searchAction={findMemories}
      originAction={showMemoryOrigins}
      editAction={updateMemory}
      removeAction={deleteMemory}
      resumeAction={resumeMemory}
    />
  );
}

function MemorySection({ userId, profile }: PersonProps) {
  return (
    <Section title="Memory" id="memory" icon={<BookMarked />}>
      <p className="muted">
        {!profile.memory_enabled
          ? "Memory is off. Saved facts are kept for later, but Sammy does not use or add to them. You can delete them below."
          : profile.allow_auto_memory
            ? "Sammy remembers useful details from your chats and calls. You can change them here."
            : "Automatic memory is off. You can still ask Sammy to remember something."}
      </p>
      <p className="muted">Deleting a fact leaves your original messages and profile details in place.</p>
      <Suspense fallback={<LoadingStatus>Loading memories…</LoadingStatus>}>
        <MemoryPanel profile={profile} userId={userId} />
      </Suspense>
    </Section>
  );
}

export async function DevicesPanel({ userId, profile }: PersonProps) {
  const bindings = await listOwnerVoiceBindings(userId, profile.id);
  const active = bindings.filter((item) => !item.revoked_at && new Date(item.expires_at) > new Date());
  const date = new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: profile.time_zone,
  });
  return (
    <div className="settings-stack device-settings">
      <Section title="Paired devices" icon={<Radio />}>
        <p>
          Anyone holding a paired device can speak as {profile.name}. Disconnect lost devices here. Times use{" "}
          {profile.time_zone}. Recent use is recorded about every five minutes.
        </p>
        {active.length ? (
          <ul className="tool-list">
            {active.map((binding) => (
              <li key={binding.id}>
                <span className="tool-icon">
                  <Mic />
                </span>
                <div>
                  <h3>
                    {binding.label || "Handheld device"} · {binding.id.slice(-4).toUpperCase()}
                  </h3>
                  <p>Paired until {date.format(new Date(binding.expires_at))}</p>
                  <p>
                    {binding.last_used_at
                      ? "Last used " + date.format(binding.last_used_at)
                      : "No use recorded yet"}
                  </p>
                  <details>
                    <summary>Rename device</summary>
                    <SettingsForm action={renameDeviceBinding} success="Device name saved.">
                      <Fields profile={profile.id} />
                      <input type="hidden" name="binding" value={binding.id} />
                      <label>
                        Name <Input name="deviceLabel" defaultValue={binding.label ?? ""} maxLength={48} />
                      </label>
                      <SettingsSave>Save device name</SettingsSave>
                    </SettingsForm>
                  </details>
                </div>
                <ConfirmDisconnect
                  label="Disconnect"
                  title={`Disconnect ${binding.id.slice(-4).toUpperCase()} from ${profile.name}?`}
                  description="This handheld device will need to be paired again to use Sammy."
                  action={revokeDeviceBinding}
                >
                  <Fields profile={profile.id} />
                  <input type="hidden" name="binding" value={binding.id} />
                </ConfirmDisconnect>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No device is paired to this profile.</p>
        )}
      </Section>
      {bindings.length > active.length && (
        <details className="guidance-disclosure">
          <summary>Past pairings</summary>
          <ul className="guidance-body">
            {bindings
              .filter((item) => !active.includes(item))
              .map((item) => (
                <li key={item.id}>
                  {item.label || "Handheld"} · {item.id.slice(-4).toUpperCase()} ·
                  {item.revoked_at
                    ? " Disconnected " + date.format(item.revoked_at)
                    : " Expired " + date.format(item.expires_at)}
                </li>
              ))}
          </ul>
        </details>
      )}
      <Section title="Pair a handheld device" icon={<Radio />}>
        {devicePairingEnabled() && profile.allow_devices ? (
          <SettingsForm action={approveDevicePairing} pendingLabel="Pairing…" success="Pairing approved.">
            <p className="muted">
              Connect the handheld device to Wi-Fi, then open Settings → Pair. Enter the six-digit code here.
            </p>
            <Fields profile={profile.id} />
            <label>
              Pairing code
              <Input
                name="code"
                className="code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                minLength={6}
                maxLength={6}
                pattern="[0-9]{6}"
                required
              />
            </label>
            <SettingsSave>Pair with {profile.name}</SettingsSave>
          </SettingsForm>
        ) : (
          <p className="muted">
            Check{" "}
            <Link className="text-link" href={householdAdminUrl("models") + "#services"}>
              New pairing in Models & tools
            </Link>{" "}
            and{" "}
            <Link className="text-link" href={householdAdminUrl("controls", profile.id)}>
              Handheld voice in Parental controls
            </Link>{" "}
            for {profile.name}.
          </p>
        )}
      </Section>
    </div>
  );
}

export async function SettingsPanel({
  profile,
  userId,
  manage = false,
  googleUrl,
  noticeCode,
}: PersonProps & { manage?: boolean; googleUrl?: string; noticeCode?: string }) {
  const { username, loginVersion, ...details } = await profileSettings(profile.id, userId);
  const settings = (
    <div className="settings-stack">
      <Section id="profile" title="Profile" icon={<CircleUserRound />}>
        <ProfileIdentity
          key={profile.name}
          admin={manage}
          details={details}
          profile={{
            id: profile.id,
            name: profile.name,
            color: profile.color,
            picture_version: profile.picture_version,
            review_name: profile.review_name,
          }}
        />
      </Section>
      <Section id="sammy" title="Customize Sammy" icon={<Settings2 />}>
        <SettingsForm action={saveProfile} success="Sammy settings saved.">
          <Fields profile={profile.id} />
          <AvatarOptions avatar={profile.avatar_preset} />
          <div className="settings-voice">
            <SammyVoice profile={profile} manage={manage} />
            <small>New calls and voice notes use the voice you save here.</small>
            <small>{noteDisclosure(profile)}</small>
          </div>
          <SettingsSave>Save Sammy settings</SettingsSave>
        </SettingsForm>
      </Section>
      <Section id="location" title="Location & units" icon={<MapPin />}>
        <SettingsForm action={saveWeatherCity} success="Location settings saved.">
          <Fields profile={profile.id} />
          <WeatherLocationFields
            profile={profile.id}
            revision={profile.location_revision}
            location={profile.allow_location}
            weather={profile.allow_weather}
            key={JSON.stringify([
              profile.id,
              profile.location_revision,
              profile.allow_weather,
              profile.allow_location,
              profile.weather_default_city,
              profile.use_current_location,
              profile.weather_units,
            ])}
            units={profile.weather_units}
            enabled={profile.use_current_location}
            saved={profile.weather_default_city}
          />
        </SettingsForm>
      </Section>
      {!manage && <MemorySection profile={profile} userId={userId} />}
      {googleUrl ? (
        <Section id="google" title="Google Workspace" icon={<Cable />}>
          <p>
            {profile.allow_google
              ? "Choose which services to connect. File reads may run immediately. File writes and every Gmail action require approval. A household owner can use your connected services when acting as you."
              : "Google access is off. You can still disconnect a saved account."}
          </p>
          <Button asChild variant="outline">
            <Link href={googleUrl} prefetch={false}>
              Manage Google connections
            </Link>
          </Button>
        </Section>
      ) : null}
      {!manage && (
        <Section id="threads" title="Threads" icon={<Archive />}>
          <p>Find and restore archived threads. Their messages and files stay with them.</p>
          <Button asChild variant="outline">
            <Link href={householdUrl(profile, "archive")}>Archived threads</Link>
          </Button>
        </Section>
      )}
      {manage && (
        <>
          <Section id="sign-in" title="Member sign-in" icon={<KeyRound />}>
            <div className="settings-share">
              <CopyProfileLink href={householdUrl(profile)} />
            </div>
            <SettingsForm action={updateCredentials} success="Sign-in details saved.">
              <Fields profile={profile.id} />
              <input type="hidden" name="loginVersion" value={loginVersion ?? ""} />
              <label>
                Username
                <Input
                  name="username"
                  minLength={3}
                  maxLength={32}
                  required
                  defaultValue={username ?? ""}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </label>
              <label>
                {username ? "New password" : "Set password"}
                <Input
                  type="password"
                  name="password"
                  autoComplete="new-password"
                  minLength={12}
                  maxLength={128}
                  required={!username}
                />
                <small>
                  {username ? "Leave blank to keep the current password." : "Use at least 12 characters."}
                </small>
              </label>
              <SettingsSave>Save sign-in details</SettingsSave>
            </SettingsForm>
          </Section>
          <Section id="delete" title="Delete profile" icon={<Trash2 />}>
            <p className="section-help">
              Permanently remove {profile.name}’s conversations, memories, saved items and sign-in.
            </p>
            <DeleteProfile profile={profile.id} name={profile.name} />
          </Section>
        </>
      )}
    </div>
  );
  if (manage) return settings;
  const notice = workspaceNotice(noticeCode);
  return (
    <div className="settings-layout member-settings">
      <ProfileNavigation key={profile.id} view="settings" google={Boolean(googleUrl)} />
      <div className="settings-content">
        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        {settings}
        <Link className="inline-link settings-related" href="/account/about/privacy">
          <ShieldQuestionMark aria-hidden size={17} /> Privacy &amp; help
        </Link>
      </div>
    </div>
  );
}
