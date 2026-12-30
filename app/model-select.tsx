"use client";

import { useState } from "react";
import { NativeSelect } from "../components/ui/native-select";

export function ModelSelect({
  name,
  initial,
  options,
  label,
  description,
}: {
  name: string;
  initial: string;
  label: string;
  description: string;
  options: { value: string; label: string; disabled: boolean; rate?: string; last?: string }[];
}) {
  const [value, setValue] = useState(initial);
  const selected = options.find((option) => option.value === value);
  const unavailable = "Saved choice no longer supported";
  const descriptionId = "model-description-" + name;
  return (
    <label className="model-row">
      <span>
        {label}
        <small id={descriptionId}>
          {description}
          {selected?.rate && <span className="model-rate">{selected.rate}</span>}
          {selected?.last && <span className="model-rate">{selected.last}</span>}
          {(!selected || selected.disabled) && (
            <strong className="model-unavailable">
              {selected ? "Setup required." : "Choose a replacement to use this job."} You can keep this choice
              while changing other jobs.
            </strong>
          )}
        </small>
      </span>
      <span className="model-choice">
        {/* Keep the native picker and form semantics. Long provider names wrap in the visible label. */}
        <span aria-hidden>{selected?.label ?? unavailable}</span>
        <NativeSelect
          name={name}
          aria-label={label}
          aria-describedby={descriptionId}
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
        >
          {!initial && (
            <option value="" disabled>
              {unavailable}
            </option>
          )}
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </NativeSelect>
      </span>
    </label>
  );
}
