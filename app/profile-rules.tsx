"use client";

import { useState } from "react";
import { ChoiceSelect } from "../components/ui/choice-select";
import { SwitchField } from "../components/ui/switch-field";
import { joinClock, splitClock } from "../lib/quiet-clock";
import type { Installation } from "../lib/installation";
import {
  controls,
  features,
  profileAccessSummary,
  type Access,
  type Feature,
  type MemoryMode,
} from "../lib/household-access";
import { MemoryField, ProfileAccess } from "./household-fields";
import { SettingsSave } from "./settings-form";

const toolNames = (ids: Feature[]) => ids.map((id) => controls[id].label).join(", ") || "None";
const choices = (values: string[]) => values.map((value) => ({ id: value, label: value }));
const hours = choices(Array.from({ length: 12 }, (_, i) => String(i + 1)));
const minutes = choices(Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0")));
const periods = choices(["AM", "PM"]);

function QuietTime({
  name,
  value,
  disabled,
  onChange,
}: {
  name: "start" | "end";
  value: string;
  disabled: boolean;
  onChange: (time: string) => void;
}) {
  const clock = splitClock(value);
  const label = name === "start" ? "Start" : "End";
  return (
    <fieldset disabled={disabled}>
      <legend>{label}s</legend>
      <div className="quiet-clock">
        <ChoiceSelect
          label={label + " hour"}
          options={hours}
          disabled={disabled}
          value={clock.hour}
          onChange={(hour) => onChange(joinClock({ ...clock, hour }))}
        />
        <span aria-hidden>:</span>
        <ChoiceSelect
          label={label + " minute"}
          options={minutes}
          disabled={disabled}
          value={clock.minute}
          onChange={(minute) => onChange(joinClock({ ...clock, minute }))}
        />
        <ChoiceSelect
          label={label + " AM or PM"}
          options={periods}
          disabled={disabled}
          value={clock.period}
          onChange={(period) => onChange(joinClock({ ...clock, period }))}
        />
        <input type="hidden" name={name} value={value} />
      </div>
    </fieldset>
  );
}

export function ProfileRules({
  name,
  zone,
  start,
  end,
  memory,
  services,
  household,
  profile,
  streamNotes = false,
  creating = false,
}: {
  name: string;
  zone: string;
  start?: string;
  end?: string;
  memory: MemoryMode;
  services: Installation;
  household: Access;
  profile: Access;
  streamNotes?: boolean;
  creating?: boolean;
}) {
  const [enabled, setEnabled] = useState(Boolean(start));
  const [from, setFrom] = useState(start ?? "20:30");
  const [to, setTo] = useState(end ?? "07:00");
  const [choices, select] = useState(profile);
  const [live, setLive] = useState(streamNotes);
  const [remember, setRemember] = useState(memory);
  const invalid = enabled && from === to;
  const changed =
    live !== streamNotes ||
    features.some((id) => choices[id] !== profile[id]) ||
    remember !== memory ||
    enabled !== Boolean(start) ||
    (enabled && (from !== start || to !== end));

  const quietHours = (
    <>
      <SwitchField
        name="quiet"
        label="Quiet hours"
        checked={enabled}
        onCheckedChange={setEnabled}
        description={`Pause new chat, calls and dictation. Times use ${zone}. An overnight window ends the following day. Existing messages and saved items stay readable. Accepted work may finish. Sammy won’t set alarms or timers due during quiet hours. Schedule changes can silence existing alerts. Local games can still run.`}
      />
      <div className="quiet-times">
        <QuietTime name="start" disabled={!enabled} value={from} onChange={setFrom} />
        <QuietTime name="end" disabled={!enabled} value={to} onChange={setTo} />
      </div>
      {invalid && (
        <p role="alert" className="field-error">
          Choose different start and end times for quiet hours.
        </p>
      )}
    </>
  );
  const canStream = choices.devices && household.devices && services.streamNotes.ready;
  const access = (
    <ProfileAccess
      household={household}
      choices={choices}
      services={services}
      onChange={(next) => {
        select(next);
        // A new opt-in cannot be saved without voice. An existing opt-in
        // can still be switched off while the connection is paused.
        if (!next.devices && !streamNotes) setLive(false);
      }}
    />
  );
  const transcription =
    canStream || live ? (
      <SwitchField
        name="streamNotes"
        label="Transcribe notes while recording"
        checked={live}
        onCheckedChange={setLive}
        description={
          (canStream
            ? "We recommend this for quicker replies to handheld notes. "
            : "Paused. Leave on to resume when handheld voice and live transcription are available. ") +
          "Your server receives audio as you record. OpenAI can receive it even if you cancel. Leave this off to send to OpenAI only after release. Live calls are separate."
        }
      />
    ) : (
      household.devices &&
      choices.devices &&
      services.devices.ready && (
        <p className="small muted">
          Handheld notes go to OpenAI after release. Check Connections to offer earlier transcription.
        </p>
      )
    );
  const learning = <MemoryField initial={memory} value={remember} services={services} onChange={setRemember} />;
  if (creating) {
    const summary = profileAccessSummary(household, choices, services);
    // Each policy change requires a fresh check, including switching back.
    const confirmation = JSON.stringify([zone, remember, enabled ? [from, to] : null, live, summary]);
    return (
      <>
        {learning}
        {transcription}
        <details className="guidance-disclosure">
          <summary>Quiet hours and tool access</summary>
          <div className="guidance-body">
            {quietHours}
            {access}
          </div>
        </details>
        <div className="small muted">
          <p>
            <strong>Allowed now</strong> · {toolNames(summary.available)}
          </p>
          {summary.future.length > 0 && (
            <p>
              <strong>Allowed when enabled and set up by the household</strong> · {toolNames(summary.future)}
            </p>
          )}
          <p>
            <strong>Off for this profile</strong> · {toolNames(summary.restricted)}
          </p>
          <p>{enabled ? `Quiet hours from ${from} until ${to} in ${zone}.` : "No quiet hours."}</p>
          {live && <p>OpenAI may receive handheld audio before release, even if a note is canceled.</p>}
        </div>
        <label className="confirm-zone">
          <input key={confirmation} type="checkbox" name="confirmZone" value={zone} required />
          Use {zone} and these memory, quiet hours and access settings for this profile.
        </label>
      </>
    );
  }
  return (
    <>
      {quietHours}
      {learning}
      {transcription}
      <h3>Access for {name}</h3>
      {access}
      <SettingsSave disabled={!changed || invalid}>Save rules for {name}</SettingsSave>
    </>
  );
}
