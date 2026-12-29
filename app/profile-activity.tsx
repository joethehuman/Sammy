"use client";

import { LoaderCircle } from "lucide-react";
import { createContext, use, useEffect, useState, type ReactNode } from "react";
import type { ThreadPage } from "../lib/chat-history";
import { useHistoryFreshness } from "./use-history-freshness";

type Activity = NonNullable<ThreadPage["activity"]>;
const idle: Activity = { working: [], quiet: false };
export const ProfileActivity = createContext(idle);
const Sending = createContext<((thread: string | null) => void) | null>(null);

// Seed the indicators without holding up the shell. After that, the existing
// visible-tab version check covers every thread, even outside the first page.
export function ActivityProvider({
  profile,
  initial,
  children,
}: {
  profile: string;
  initial: Promise<ThreadPage | null>;
  children: ReactNode;
}) {
  const [activity, setActivity] = useState(idle);
  const [sending, setSending] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void initial.then((page) => {
      if (!cancelled && page?.activity) setActivity(page.activity);
    });
    return () => {
      cancelled = true;
    };
  }, [initial]);
  useHistoryFreshness(
    profile,
    undefined,
    activity.working.length > 0,
    async (_version, signal, _profile, state) => {
      if (signal.aborted || !state.working || state.quiet === undefined) return;
      const { working, quiet } = state;
      setActivity((previous) =>
        previous.quiet === quiet &&
        previous.working.length === working.length &&
        previous.working.every((id, index) => id === working[index])
          ? previous
          : { working, quiet },
      );
    },
  );
  const value =
    sending && !activity.working.includes(sending)
      ? { ...activity, working: [...activity.working, sending] }
      : activity;
  return (
    <Sending value={setSending}>
      <ProfileActivity value={value}>{children}</ProfileActivity>
    </Sending>
  );
}

// Cover the time between clicking Send and the server acknowledging the
// turn. Navigation, a rejected send or receipt of the turn clears this hint.
export function useSendingThread(thread: string | null) {
  const setSending = use(Sending);
  useEffect(() => {
    if (!thread || !setSending) return;
    setSending(thread);
    return () => setSending(null);
  }, [thread, setSending]);
}

export function WorkingIndicator() {
  return (
    <span className="thread-working" title="Working">
      <LoaderCircle size={15} aria-hidden />
      <span className="sr-only">Working</span>
    </span>
  );
}
