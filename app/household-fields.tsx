"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/native-select";
import { SwitchField } from "../components/ui/switch-field";
import { accessState, controls, features, type Access, type MemoryMode } from "../lib/household-access";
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
        Household time zone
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
        <small>
          Type a city such as London to search. Quiet hours, birthdays and activity dates follow this clock.
        </small>
      </label>
      <div className="guidance-buttons">
        <Button type="button" variant="outline" onClick={suggest}>
          Use my browser’s time zone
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
        {services.automatic.ready && (
          <>
            <strong>We recommend Automatic.</strong> Sammy can pick up details like “I play goalie” in
            conversation. Paid models review messages for details worth saving.{" "}
          </>
        )}
        <strong>On request</strong> uses saved facts and makes changes only when asked. <strong>Off</strong>{" "}
        keeps saved facts without using or adding to them. Members can review and remove facts in Settings.
        History and profile details are separate.
        {!services.memory.ready
          ? " Memory is unavailable. Check Connections."
          : !services.automatic.ready &&
            " Automatic learning is paused. Eligible messages on Automatic can be processed when it resumes."}
      </small>
    </label>
  );
}

export function ProfileAccess({
  household,
  choices,
  services,
  onChange,
}: {
  household: Access;
  choices: Access;
  services: Installation;
  onChange: (permissions: Access) => void;
}) {
  const group = useId();
  return (
    <>
      <p>
        <strong>Follow household</strong> allows a tool whenever the household enables it.{" "}
        <strong>Keep off</strong> blocks the tool for this profile even if it’s enabled later. Check{" "}
        <Link className="text-link" href={householdAdminUrl("settings") + "#tools"}>
          household tools
        </Link>{" "}
        and{" "}
        <Link className="text-link" href={householdAdminUrl("connections")}>
          Connections
        </Link>{" "}
        for the other limits.
      </p>
      {features.map((id) => {
        const field = group + id;
        const state = accessState(household[id], choices[id], services[id].ready);
        return (
          <div className="access-choice" key={id}>
            <div>
              <label htmlFor={field}>{controls[id].label}</label>
              <small id={field + "-help"}>
                <strong aria-live="polite">{state}.</strong> {controls[id].detail}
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
              <option value="off">Keep off</option>
            </NativeSelect>
          </div>
        );
      })}
    </>
  );
}

export function HouseholdTools({ initial, services }: { initial: Access; services: Installation }) {
  const [values, update] = useState(initial);
  const active = features.filter((id) => services[id].ready);
  const suggested = active.filter((id) => id === "web" || id === "weather");
  return (
    <>
      <p>
        Turning on a tool allows it for every profile that follows the household, including profiles created
        while it was off. A profile’s own restrictions stay in place. Turning a tool off can cancel work that
        uses it.
      </p>
      {suggested.some((id) => !values[id]) && (
        <div className="guidance-buttons">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              const next = { ...values };
              for (const id of suggested) next[id] = true;
              update(next);
            }}
          >
            Select {suggested.length === 2 ? "search and weather" : controls[suggested[0]].label.toLowerCase()}
          </Button>
          <small>Check your choices before saving.</small>
        </div>
      )}
      {features.map((id) => (
        <SwitchField
          key={id}
          name={id}
          label={controls[id].label}
          checked={values[id]}
          disabled={!services[id].ready && !initial[id]}
          onCheckedChange={(allow) => update({ ...values, [id]: allow })}
          description={(services[id].ready ? "" : "Setup required. ") + controls[id].detail}
        />
      ))}
      {active.length < features.length && (
        <Link className="text-link" href={householdAdminUrl("connections")}>
          See what needs setup
        </Link>
      )}
      <SettingsSave disabled={features.every((id) => values[id] === initial[id])}>
        Save household tools
      </SettingsSave>
    </>
  );
}
