"use client";

import { useState } from "react";
import { NativeSelect } from "../components/ui/native-select";
import { reviewWindows } from "../lib/review-retention";
import { SettingsSave } from "./settings-form";

export function ReplyRetention({ current }: { current: number }) {
  const [days, setDays] = useState(current);
  const shorter = days < current;
  return (
    <>
      <label>
        Review history for all profiles
        <NativeSelect name="reviewDays" value={days} onChange={(event) => setDays(Number(event.target.value))}>
          {reviewWindows.map((value) => (
            <option key={value} value={value}>
              {value ? value + " days" : "Off"}
            </option>
          ))}
        </NativeSelect>
        <small>
          Off stops saving removed wording for owners. Safety checks, withdrawals and ordinary conversation
          history still work. Longer settings apply only to new records. Sammy’s backup tool leaves review
          records out. Other snapshots may retain copies.
        </small>
      </label>
      {shorter && (
        <label key={days}>
          <span className="flex items-start gap-2">
            <input
              className="mt-1 size-4 shrink-0"
              type="checkbox"
              name="confirmRetention"
              value={days}
              required
            />
            {days
              ? "Permanently delete review records and individual feedback at least " +
                days +
                " days old for every profile. Remaining records will expire sooner."
              : "Permanently delete all review records and individual feedback for every profile."}
          </span>
        </label>
      )}
      <SettingsSave disabled={days === current}>
        {shorter ? "Delete and save" : "Save review history"}
      </SettingsSave>
    </>
  );
}
