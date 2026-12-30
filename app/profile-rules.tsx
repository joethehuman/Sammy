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
  onChange,
}: {
  name: "start" | "end";
  value: string;
  onChange: (time: string) => void;
}) {
  const clock = splitClock(value);
  const label = name === "start" ? "Start" : "End";
  return (
    <fieldset>
      <legend>{label}s</legend>
      <div className="quiet-clock">
        <ChoiceSelect
          label={label + " hour"}
          options={hours}
          value={clock.hour}
          onChange={(hour) => onChange(joinClock({ ...clock, hour }))}
        />
        <span aria-hidden>:</span>
        <ChoiceSelect
          label={label + " minute"}
          options={minutes}
          value={clock.minute}
          onChange={(minute) => onChange(joinClock({ ...clock, minute }))}
        />
        <ChoiceSelect
          label={label + " AM or PM"}
          options={periods}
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
  profileId,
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
  profileId?: string;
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
        submitOff
        label="Quiet hours"
        checked={enabled}
        onCheckedChange={setEnabled}
        description={
          enabled
            ? `Pauses new chat, calls, dictation and alerts in ${zone}. Overnight schedules end the next day.`
            : "Pause new chat, calls, dictation and alerts on a schedule."
        }
      />
      {enabled && (
        <div className="quiet-times">
          <QuietTime name="start" value={from} onChange={setFrom} />
          <QuietTime name="end" value={to} onChange={setTo} />
        </div>
      )}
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
      profileId={profileId}
      initial={profile}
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
    canStream || streamNotes ? (
      <SwitchField
        name="streamNotes"
        submitOff
        label="Transcribe notes while recording"
        checked={live}
        onCheckedChange={setLive}
        description={
          (canStream
            ? "For quicker replies. "
            : "Paused. Resumes when voice and live transcription are available. ") +
          "Your server gets audio as you record. OpenAI can hear it even if you cancel. Leave off to send only after release."
        }
      />
    ) : (
      <>
        <input type="hidden" name="streamNotes" value="off" />
        {household.devices && choices.devices && services.devices.ready && (
          <p className="small muted">
            Handheld notes go to OpenAI after release. Early transcription needs setup.
          </p>
        )}
      </>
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
      <details id="access" className="guidance-disclosure" aria-label={"Tool access for " + name}>
        <summary>
          Tool access{" "}
          <small>
            {profileAccessSummary(household, choices, services).available.length} of {features.length} allowed
          </small>
        </summary>
        <div className="guidance-body">{access}</div>
      </details>
      <SettingsSave disabled={!changed || invalid}>Save rules</SettingsSave>
    </>
  );
}
