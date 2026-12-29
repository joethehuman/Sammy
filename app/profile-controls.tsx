"use client";

import { useRef, useState } from "react";
import { Check, Copy, Plus, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/native-select";
import { SwitchField } from "../components/ui/switch-field";
import type { Installation } from "../lib/installation";
import { features, type Access } from "../lib/household-access";
import { ProfileRules } from "./profile-rules";
import { createProfile, deleteProfile, saveIdentity } from "./profile-actions";
import { ColorField } from "../components/ui/color-field";
import { SettingsFooter, SettingsForm, SettingsSave } from "./settings-form";
import { ProfilePhotoField } from "./profile-photo-field";
import { profileSlug } from "../lib/profile-name";
import type { ProfileDetails } from "../lib/profile-identity";
import { Submit } from "./submit";

const inherit = Object.fromEntries(features.map((key) => [key, true])) as Access;

type NewProfileProps = {
  zone: string;
  requestId: string;
  revision: number;
  services: Installation;
  household: Access;
};
export function CreateProfile(props: NewProfileProps) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" className="new-profile">
          <Plus />
          Add profile
        </Button>
      </DialogTrigger>
      <DialogContent className="create-profile-dialog">
        <DialogHeader>
          <DialogTitle>Add a profile</DialogTitle>
          <DialogDescription>
            Owners can open this profile and read its chats. Explain this before sharing a login.
          </DialogDescription>
        </DialogHeader>
        <CreateProfileForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

function CreateProfileForm({ zone, requestId, revision, services, household }: NewProfileProps) {
  const [requestKey] = useState(requestId);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  return (
    <SettingsForm
      action={createProfile.bind(null, null)}
      className="form-stack create-profile"
      success="Profile created."
      pendingLabel="Creating profile…"
    >
      <input type="hidden" name="requestId" value={requestKey} />
      <div className="settings-fields profile-basics">
        <ProfileNameField name={name} setName={setName} />
        <ColorField initial="#2175be" />
      </div>
      <PersonalDetails admin />
      <input type="hidden" name="settingsRevision" value={revision} />
      <ProfileRules
        creating
        profile={inherit}
        name={name}
        zone={zone}
        services={services}
        household={household}
        memory={services.memory.ready ? "manual" : "off"}
      />
      <div className="settings-fields">
        <label>
          Username
          <Input
            name="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            minLength={3}
            maxLength={32}
            pattern="[A-Za-z0-9._\-]{3,32}"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
          />
        </label>
        <label>
          Password
          <Input
            name="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            type="password"
            minLength={12}
            maxLength={128}
            autoComplete="new-password"
            required
          />
          <small>Use at least 12 characters.</small>
        </label>
      </div>
      <SettingsFooter>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Submit>Create profile</Submit>
        </DialogFooter>
      </SettingsFooter>
    </SettingsForm>
  );
}

function ProfileNameField({
  name,
  setName,
  review = false,
}: {
  name: string;
  setName: (name: string) => void;
  review?: boolean;
}) {
  const slug = profileSlug(name);
  return (
    <label>
      Profile name
      <Input
        name="name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        maxLength={32}
        autoComplete="off"
        required
      />
      <small>
        {slug
          ? `${review ? "Suggested link" : "Profile link"} /${slug}`
          : name
            ? "Choose a name that can be used as a profile link."
            : "Sets the profile link."}
      </small>
    </label>
  );
}

function PersonalDetails({ admin, details }: { admin: boolean; details?: ProfileDetails }) {
  const [preferred, setPreferred] = useState(details?.preferredName ?? "");
  const [pronouns, setPronouns] = useState(details?.genderOrPronouns ?? "");
  const [birthday, setBirthday] = useState(details?.birthday ?? "");
  const [band, setBand] = useState<string>(details?.ageBand ?? "");
  const dateInput = useRef<HTMLInputElement>(null);
  function clearBirthday() {
    const input = dateInput.current;
    if (!input) return;
    // WebKit restores the default date on clear. Reset both, then tell
    // Settings about the edit so it dismisses any previous save message.
    input.defaultValue = "";
    input.valueAsDate = null;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  }
  return (
    <fieldset className="personal-details">
      <legend>
        Personal details <small>(optional)</small>
      </legend>
      <div className={admin ? "settings-fields admin-details" : "settings-fields"}>
        <label>
          Preferred name
          <Input
            name="preferredName"
            value={preferred}
            onChange={(event) => setPreferred(event.target.value)}
            maxLength={32}
            placeholder="Same as name"
            autoComplete="off"
          />
        </label>
        <label>
          Gender or pronouns
          <Input
            name="genderOrPronouns"
            value={pronouns}
            onChange={(event) => setPronouns(event.target.value)}
            maxLength={32}
            placeholder="e.g. they/them"
            autoComplete="off"
          />
        </label>
        <div className="flex items-end gap-1">
          <label className="min-w-0 flex-1">
            Birthday
            <Input
              ref={dateInput}
              type="date"
              name={admin ? "birthday" : undefined}
              value={birthday}
              readOnly={!admin}
              disabled={!!band}
              onChange={(event) => setBirthday(event.target.value)}
              autoComplete="off"
            />
          </label>
          {admin && birthday && (
            <Button
              type="button"
              variant="link"
              className="h-11 px-1"
              aria-label="Clear birthday"
              onClick={clearBirthday}
            >
              Clear
            </Button>
          )}
        </div>
        <label>
          Age range
          <NativeSelect
            name={admin ? "ageBand" : undefined}
            value={band}
            disabled={!admin || !!birthday}
            onChange={(event) => setBand(event.target.value)}
          >
            <option value="">Unspecified</option>
            <option value="under 8">Under 8</option>
            <option value="8–12">8–12</option>
            <option value="13+">13+</option>
          </NativeSelect>
        </label>
        {admin && band && <input type="hidden" name="birthday" value="" />}
        {admin && birthday && <input type="hidden" name="ageBand" value="" />}
        <small className={admin ? "col-span-full" : undefined}>
          {admin
            ? "Choose an age range without sharing a date, or enter a birthday so the age updates automatically. Clear one to use the other."
            : "Your household admin can set an age range or birthday. You can always ask for a different explanation."}
        </small>
      </div>
    </fieldset>
  );
}

export function ProfileIdentity({
  profile,
  admin,
  details,
}: {
  profile: { id: string; name: string; color: string; picture_version: string | null; review_name: boolean };
  admin: boolean;
  details: ProfileDetails & { version: string };
}) {
  const [name, setName] = useState(profile.name);
  const [file, setFile] = useState<File | null>(null);
  const review = profile.review_name && name.trim().normalize("NFC") === profile.name;
  async function submit(form: FormData) {
    if (file) {
      if (!form.has("cropZoom")) return "Wait for the picture preview before saving.";
      form.set("picture", file);
    }
    const error = await saveIdentity(form);
    if (!error) setFile(null);
    return error;
  }
  return (
    <SettingsForm action={submit} success="Profile settings saved.">
      <input type="hidden" name="profile" value={profile.id} />
      <input type="hidden" name="expectedName" value={profile.name} />
      <input type="hidden" name="detailsVersion" value={details.version} />
      {admin && <input type="hidden" name="manage" value="yes" />}
      <ProfilePhotoField key={profile.picture_version} profile={profile} file={file} onFile={setFile} />
      <div className="settings-fields profile-basics">
        <ProfileNameField name={name} setName={setName} review={review} />
        <ColorField initial={profile.color} />
      </div>
      {review && profileSlug(name) && (
        <SwitchField
          name="reviewName"
          defaultChecked={false}
          label="Use the suggested profile link"
          description="Leave this off to keep the current link. Previous links will still work."
        />
      )}
      <PersonalDetails key={details.version} admin={admin} details={details} />
      <small>
        Changing a name or personal detail can stop a reply or call. Some older memories and facts you edited
        will pause. Check them in Memory. Your past chats stay available.
      </small>
      <SettingsSave>Save profile</SettingsSave>
    </SettingsForm>
  );
}

export function DeleteProfile({ profile, name }: { profile: string; name: string }) {
  const [confirmation, setConfirmation] = useState("");
  return (
    <Dialog onOpenChange={() => setConfirmation("")}>
      <DialogTrigger asChild>
        <Button variant="outline" className="danger">
          <Trash2 />
          Delete profile
        </Button>
      </DialogTrigger>
      <DialogContent className="settings-confirm">
        <DialogHeader>
          <DialogTitle>Delete {name}’s profile?</DialogTitle>
          <DialogDescription>
            This permanently removes the profile, conversations, memory, saved items, and member sign-in. Paired
            devices will disconnect.
          </DialogDescription>
        </DialogHeader>
        <SettingsForm action={deleteProfile} pendingLabel="Deleting profile…" success="Profile deleted.">
          <input type="hidden" name="profile" value={profile} />
          <label>
            Type DELETE to confirm
            <Input
              name="confirmation"
              required
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <SettingsFooter>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Submit variant="destructive" disabled={confirmation !== "DELETE"}>
                Delete profile
              </Submit>
            </DialogFooter>
          </SettingsFooter>
        </SettingsForm>
      </DialogContent>
    </Dialog>
  );
}

export function CopyProfileLink({ href }: { href: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "select">("idle");
  const [url, setUrl] = useState("");
  return (
    <div className="share-link">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={async () => {
          const link = new URL(href, window.location.origin).href;
          setUrl(link);
          try {
            await navigator.clipboard.writeText(link);
            setStatus("copied");
          } catch {
            setStatus("select");
          }
        }}
      >
        {status === "copied" ? <Check /> : <Copy />}
        <span aria-live="polite">{status === "copied" ? "Link copied" : "Copy profile link"}</span>
      </Button>
      {status === "select" && (
        <label>
          Profile link
          <Input readOnly value={url} onFocus={(event) => event.target.select()} />
        </label>
      )}
    </div>
  );
}
