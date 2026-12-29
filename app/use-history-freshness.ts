"use client";

import { useEffect, useEffectEvent } from "react";

type Versions = {
  sidebar: string;
  transcript: string | null;
  profileVersion: string;
  quiet?: boolean;
  working?: string[];
  saved?: string;
};
type Subscription = {
  conversation?: string;
  pending: () => boolean;
  update: (
    version: string | null,
    signal: AbortSignal,
    profileVersion: string,
    state: Versions,
  ) => Promise<void>;
};
type Poll = { subscribers: Set<Subscription>; check: () => void; stop: () => void };
const polls = new Map<string, Poll>();

function start(profile: string): Poll {
  const subscribers = new Set<Subscription>();
  const controller = new AbortController();
  let timer: number;
  let busy = false;
  let again = false;

  function schedule(delay: number) {
    window.clearTimeout(timer);
    timer = window.setTimeout(check, delay);
  }

  async function check() {
    if (document.hidden || controller.signal.aborted) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      const listeners = [...subscribers];
      const conversation = listeners.find((item) => item.conversation)?.conversation;
      const query = new URLSearchParams({ profile, versions: "1" });
      if (conversation) query.set("conversation", conversation);
      const response = await fetch("/api/conversations?" + query, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (response.status === 401 || response.status === 404) {
        window.location.reload();
        return;
      }
      if (!response.ok) return;
      const versions: Versions = await response.json();
      await Promise.allSettled(
        listeners
          .filter((item) => subscribers.has(item) && (!item.conversation || item.conversation === conversation))
          .map((item) =>
            item.update(
              item.conversation ? versions.transcript : versions.sidebar,
              controller.signal,
              versions.profileVersion,
              versions,
            ),
          ),
      );
    } catch {
      // A visible tab retries after an interrupted request.
    } finally {
      busy = false;
      if (!controller.signal.aborted)
        schedule(again ? 0 : [...subscribers].some((item) => item.pending()) ? 2200 : 8000);
      again = false;
    }
  }
  // A window can regain focus without a visibility change. A restored
  // page may also have slept through the household's schedule boundary.
  // If the previous request is still resolving, queue one fresh check.
  // Its result may predate work started in another window.
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) void check();
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  window.addEventListener("pageshow", restore);
  schedule(8000);
  return {
    subscribers,
    check,
    stop() {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", restore);
    },
  };
}

export function historyChanged(profile: string) {
  polls.get(profile)?.check();
}

export function useHistoryFreshness(
  profile: string,
  conversation: string | undefined,
  pending: boolean,
  update: Subscription["update"],
) {
  const onUpdate = useEffectEvent(update);
  const isPending = useEffectEvent(() => pending);
  useEffect(() => {
    if (conversation === "") return;
    const poll = polls.get(profile) ?? start(profile);
    polls.set(profile, poll);
    const life = new AbortController();
    const subscription: Subscription = {
      conversation,
      pending: isPending,
      update: (version, signal, profileVersion, state) =>
        onUpdate(version, AbortSignal.any([signal, life.signal]), profileVersion, state),
    };
    poll.subscribers.add(subscription);
    return () => {
      life.abort();
      poll.subscribers.delete(subscription);
      if (!poll.subscribers.size) {
        poll.stop();
        polls.delete(profile);
      }
    };
  }, [profile, conversation]);
  useEffect(() => {
    if (pending) historyChanged(profile);
  }, [profile, conversation, pending]);
}
