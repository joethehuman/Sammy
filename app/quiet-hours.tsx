"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { historyChanged, useHistoryFreshness } from "./use-history-freshness";

// Keep the same composer mounted so a boundary never discards a draft.
// The shared visible-tab check covers clock skew, sleep and schedule edits.
export function QuietHours({
  profile,
  active,
  changesAt,
  notice,
}: {
  profile: string;
  active: boolean;
  changesAt?: number;
  notice?: string;
}) {
  const router = useRouter();
  useHistoryFreshness(profile, undefined, false, async (_version, signal, _profile, state) => {
    if (!signal.aborted && state.quiet !== undefined && state.quiet !== active) router.refresh();
  });
  useEffect(() => {
    if (!changesAt) return;
    const timer = window.setTimeout(() => historyChanged(profile), Math.max(0, changesAt - Date.now() + 50));
    return () => window.clearTimeout(timer);
  }, [changesAt, profile]);
  return notice ? (
    <div className="workspace-feedback">
      <p className="notice" role="status">
        {notice}
      </p>
    </div>
  ) : null;
}
