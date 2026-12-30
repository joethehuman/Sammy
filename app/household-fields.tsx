"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/native-select";
import { SwitchField } from "../components/ui/switch-field";
import {
  accessState,
  controls,
  features,
  type Access,
  type Feature,
  type MemoryMode,
} from "../lib/household-access";
import { householdAdminUrl } from "../lib/household-admin-url";
import type { Installation } from "../lib/installation";
import { SettingsSave } from "./settings-form";

export function TimeZoneField({ initial, zones }: { initial: string; zones: string[] }) {
  const list = useId();
  const [zone, select] = useState(initial);
  const [note, setNote] = useState("");
  function suggest() {
    const guess = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (guess && zones.includes(guess)) {
      select(guess);
      setNote("Check the suggested time zone before saving.");
    } else setNote("Choose a time zone from the list.");
  }
  return (
    <>
      <label>
        Time zone
        <Input
          list={list}
          name="timeZone"
          autoComplete="off"
          value={zone}
          required
          onChange={(event) => select(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
        />
        <datalist id={list}>
          {zones.map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
        <small>Sets quiet hours, birthdays and activity dates.</small>
      </label>
      <div className="guidance-buttons">
        <Button type="button" variant="outline" onClick={suggest}>
          Use my time zone
        </Button>
        {note && <small role="status">{note}</small>}
      </div>
    </>
  );
}

export function MemoryField({
  initial,
  value,
  services,
  onChange,
}: {
  initial: MemoryMode;
  value: MemoryMode;
  services: Pick<Installation, "memory" | "automatic">;
  onChange: (value: MemoryMode) => void;
}) {
  const help = useId();
  return (
    <label>
      Memory
      <NativeSelect
        name="memory"
        aria-label="Memory"
        aria-describedby={help}
        value={value}
        required
        onChange={(event) => onChange(event.target.value as MemoryMode)}
      >
        <option value="off">Off</option>
        <option value="manual" disabled={!services.memory.ready && initial !== "manual"}>
          On request
        </option>
        <option value="automatic" disabled={!services.automatic.ready && initial !== "automatic"}>
          Automatic
        </option>
      </NativeSelect>
      <small id={help}>
        {services.automatic.ready &&
          value !== "automatic" &&
          "We recommend Automatic. Paid models can save details from conversations. "}
        {value === "automatic" && "Automatic uses paid models to find and save details from conversations."}
        {value === "manual" && "Sammy uses saved facts and updates them when asked."}
        {value === "off" && "Saved facts stay stored. Sammy won’t use or add to them."}
        {!services.memory.ready
          ? " Memory needs setup."
          : !services.automatic.ready &&
            value === "automatic" &&
            " Learning is paused. Eligible messages may be processed when it resumes."}
      </small>
    </label>
  );
}

export function ProfileAccess({
  household,
  profileId,
  initial,
  choices,
  services,
  onChange,
}: {
  household: Access;
  profileId?: string;
  initial: Access;
  choices: Access;
  services: Installation;
  onChange: (permissions: Access) => void;
}) {
  const group = useId();
  return (
    <>
      <p>
        Household tools must be on first. Block keeps a tool off for this profile, even if it’s enabled later.{" "}
        {profileId && (
          <Link className="text-link" href={householdAdminUrl("models", profileId) + "#tools"}>
            Household tools
          </Link>
        )}
      </p>
      {features.map((id) => {
        const field = group + id;
        const state = accessState(household[id], choices[id], services[id].ready);
        return (
          <div className="access-choice" key={id}>
            <div>
              <label htmlFor={field}>{controls[id].label}</label>
              <small id={field + "-help"}>
                <span aria-live="polite">{state}</span>
                {household[id] && choices[id] !== initial[id] && (
                  <span className="tool-warning">{choices[id] ? controls[id].detail : revokeWarning(id)}</span>
                )}
              </small>
            </div>
            <NativeSelect
              id={field}
              name={"permit_" + id}
              aria-describedby={field + "-help"}
              value={choices[id] ? "on" : "off"}
              onChange={(event) => onChange({ ...choices, [id]: event.currentTarget.value === "on" })}
            >
              <option value="on">Follow household</option>
              <option value="off">Block</option>
            </NativeSelect>
          </div>
        );
      })}
    </>
  );
}

function revokeWarning(id: Feature) {
  if (id === "devices") return "Saving unpairs existing handhelds.";
  if (id === "google") return "Saving disconnects linked Google accounts.";
  if (id === "workspace") return "Saving can cancel projects in progress.";
  return "Saving can stop work that uses this tool.";
}

export function HouseholdTools({
  initial,
  services,
  members,
  ruleProfile,
}: {
  initial: Access;
  services: Installation;
  members: { name: string; choices: Access }[];
  ruleProfile?: string;
}) {
  const [values, update] = useState(initial);
  const dirty = features.some((id) => values[id] !== initial[id]);
  return (
    <>
      <div className="tool-intro">
        <p>New profiles follow the household unless you choose Block.</p>
        <Link className="text-link" href={householdAdminUrl("controls", ruleProfile) + "#access"}>
          Set limits by person
        </Link>
      </div>
      <div className="tool-switches">
        {features.map((id) => {
          const names = members.filter((member) => member.choices[id]).map((member) => member.name);
          const audience = !members.length
            ? "No profiles yet"
            : names.length === 0
              ? "Blocked for everyone"
              : names.join(", ");
          const enabled = values[id];
          const status = !services[id].ready
            ? enabled
              ? "On, needs setup"
              : "Setup required"
            : enabled
              ? ""
              : "Off";
          return (
            <div key={id}>
              <SwitchField
                name={id}
                submitOff
                label={controls[id].label}
                checked={enabled}
                disabled={!services[id].ready && !initial[id]}
                onCheckedChange={(allow) => update({ ...values, [id]: allow })}
                description={
                  status ? status + " · " + (names.length ? "Would allow " : "") + audience : audience
                }
              />
              {enabled !== initial[id] && (
                <p role="status" className="tool-warning">
                  {enabled ? controls[id].detail : revokeWarning(id)}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="guidance-controls">
        {dirty && (
          <Button variant="ghost" type="button" onClick={() => update(initial)}>
            Discard
          </Button>
        )}
        <SettingsSave disabled={!dirty}>Save tools</SettingsSave>
      </div>
    </>
  );
}
