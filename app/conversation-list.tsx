"use client";

import { Pin } from "lucide-react";
import Link, { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { carryThreadPages, compareThreads } from "../lib/chat-pagination";
import type { ThreadPage } from "../lib/chat-history";
import { newThreadTitle } from "../lib/chat-title";
import { householdUrl } from "../lib/household-controls";
import { ProfileActivity, WorkingIndicator } from "./profile-activity";
import { ThreadMenu, type ThreadChange } from "./thread-menu";
import { historyChanged, useHistoryFreshness } from "./use-history-freshness";
import { useHistoryReviews } from "./use-history-reviews";

type ProfileLink = { id: string; profile_slug: string | null; viewVersion?: string };

export function useConversationList(profile: ProfileLink, serverPage: ThreadPage, current?: string) {
  const router = useRouter();
  const [source, setSource] = useState(serverPage);
  const [initial, setInitial] = useState(serverPage);
  if (source !== serverPage) {
    setSource(serverPage);
    setInitial(serverPage);
  }
  const request = useRef<AbortController | null>(null);
  const [older, setOlder] = useState<ThreadPage>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [previous, setPrevious] = useState(initial);
  if (previous !== initial) {
    setPrevious(initial);
    if (older) setOlder(carryThreadPages(previous, initial, older));
  }
  useHistoryFreshness(
    profile.id,
    undefined,
    Boolean(initial.reviewPending),
    async (version, signal, profileVersion) => {
      if (profile.viewVersion && profileVersion !== profile.viewVersion) {
        router.refresh();
        return;
      }
      if (version === initial.version && !initial.reviewPending) return;
      const query = new URLSearchParams({
        profile: profile.id,
        chats: initial.archived ? "archived" : "recent",
        first: "1",
      });
      const fetchPage = async () => {
        const response = await fetch("/api/conversations?" + query, { signal, cache: "no-store" });
        if (!response.ok) throw new Error("Conversation list unavailable");
        return response.json() as Promise<ThreadPage>;
      };
      const page = await fetchPage();
      if (signal.aborted) return;
      // Rebuild the loaded window on changes so moved or archived rows cannot survive in older pages.
      const loaded = older?.items.length ?? 0;
      const items: ThreadPage["items"] = [];
      let next = page.next;
      while (next && items.length < loaded) {
        query.delete("first");
        query.set("before", next.id);
        query.set("activity", next.activity);
        query.set("pinned", next.pinned ? "1" : "0");
        const batch = await fetchPage();
        items.push(...batch.items);
        next = batch.next;
      }
      if (signal.aborted) return;
      cancelLoad();
      setPrevious(page);
      setInitial(page);
      setOlder(loaded ? { ...page, items, next } : undefined);
    },
  );
  const before = older ? older.next : initial.next;
  const currentIds = new Set(initial.items.map(({ id }) => id));
  const history = (older?.items ?? []).filter(({ id }) => !currentIds.has(id));
  const entries = [...initial.items, ...history].sort(compareThreads);

  useHistoryReviews<ThreadPage["items"][number]>(
    new URLSearchParams({
      profile: profile.id,
      chats: initial.archived ? "archived" : "recent",
    }).toString(),
    history.filter((row) => row.reviewPending).map((row) => row.id),
    25,
    (requested, rows) => {
      const ids = new Set(requested);
      const refreshed = new Map(rows.map((row) => [row.id, row]));
      setOlder(
        (page) =>
          page && {
            ...page,
            items: page.items.flatMap((row) => (ids.has(row.id) ? (refreshed.get(row.id) ?? []) : row)),
          },
      );
    },
  );

  useEffect(() => () => request.current?.abort(), []);

  async function loadThreads() {
    if (!before || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setOlder(
      (page) => page ?? { archived: initial.archived, version: initial.version, items: [], next: before },
    );
    setLoading(true);
    setFailed(false);
    try {
      const query = new URLSearchParams({
        profile: profile.id,
        before: before.id,
        activity: before.activity,
        pinned: before.pinned ? "1" : "0",
        chats: initial.archived ? "archived" : "recent",
      });
      const response = await fetch(`/api/conversations?${query}`, { signal: controller.signal });
      if (!response.ok) throw new Error("Conversation list unavailable");
      const page: ThreadPage = await response.json();
      if (controller.signal.aborted) return;
      setOlder((previous) => {
        if (previous && previous.next !== before) return previous;
        const items = new Map(previous?.items.map((row) => [row.id, row]));
        for (const row of page.items) items.set(row.id, row);
        return { ...page, items: [...items.values()] };
      });
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (request.current === controller) request.current = null;
    }
  }

  function cancelLoad() {
    request.current?.abort();
    request.current = null;
    setLoading(false);
    setFailed(false);
  }

  function onThreadChange(id: string, change: ThreadChange, title: string) {
    const update = (page: ThreadPage): ThreadPage => ({
      ...page,
      items: page.items.flatMap((item) => {
        if (item.id !== id) return [item];
        if (change === "archive" || change === "restore") return [];
        if (change === "rename") return [{ ...item, title, reviewPending: false }];
        return [{ ...item, pinned: change === "pin" }];
      }),
    });
    cancelLoad();
    const updated = update(initial);
    setInitial(updated);
    setPrevious(updated);
    setOlder((page) => page && update(page));
    historyChanged(profile.id);
    if (change === "archive" && id === current) router.replace(householdUrl(profile), { scroll: false });
  }

  return {
    entries,
    archived: initial.archived,
    more: Boolean(before),
    loading,
    failed,
    loadThreads,
    onThreadChange,
  };
}

export function ArchivedChats({
  profile,
  timeZone,
  initial,
}: {
  profile: ProfileLink;
  timeZone: string;
  initial: ThreadPage;
}) {
  const list = useConversationList(profile, initial);
  return <ConversationList profile={profile} timeZone={timeZone} list={list} />;
}

export function ConversationList({
  profile,
  timeZone,
  list,
  current,
  onChoose,
}: {
  profile: ProfileLink;
  timeZone: string;
  list: ReturnType<typeof useConversationList>;
  current?: string;
  onChoose?: () => void;
}) {
  const router = useRouter();
  const { working } = use(ProfileActivity);
  const lastIntent = useRef({ href: "", at: 0 });
  function warmThread(id: string) {
    const href = householdUrl(profile, "chat", { conversation: id });
    const now = Date.now();
    if (
      now - lastIntent.current.at < 3000 ||
      (href === lastIntent.current.href && now - lastIntent.current.at < 20_000)
    )
      return;
    lastIntent.current = { href, at: now };
    router.prefetch(href);
  }
  const { entries, archived, more, loading, failed, loadThreads, onThreadChange } = list;
  // WebKit and Node use different connecting words in combined date/time formats.
  const dates = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone });
  const times = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone });
  function activityLabel(activity: string) {
    const date = new Date(activity.slice(0, 23) + "Z");
    return dates.format(date) + ", " + times.format(date).replace(/\s+/gu, " ");
  }
  return (
    <div className="thread-list" aria-busy={loading}>
      {entries.length ? (
        <ul>
          {entries.map((thread) => (
            <li key={thread.id}>
              <Link
                href={householdUrl(profile, "chat", { conversation: thread.id })}
                prefetch={false}
                onMouseEnter={() => warmThread(thread.id)}
                onFocus={() => warmThread(thread.id)}
                onTouchStart={() => warmThread(thread.id)}
                aria-current={thread.id === current ? "page" : undefined}
                onNavigate={onChoose}
              >
                <ThreadTitle title={thread.title || newThreadTitle} />
                {thread.pinned && (
                  <>
                    <Pin size={13} aria-hidden />
                    <span className="sr-only">Pinned</span>
                  </>
                )}
                {!archived &&
                  (working.includes(thread.id) ? (
                    <WorkingIndicator />
                  ) : (
                    thread.unread &&
                    thread.id !== current && (
                      <>
                        <span className="thread-unread-dot" aria-hidden="true" />
                        <span className="sr-only">Unread</span>
                      </>
                    )
                  ))}
                <time className={archived ? "archive-date" : "sr-only"} dateTime={thread.activity}>
                  {activityLabel(thread.activity)}
                </time>
              </Link>
              <ThreadMenu thread={thread} profile={profile.id} archived={archived} onChange={onThreadChange} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">{archived ? "No archived threads." : "No threads yet."}</p>
      )}
      {more && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="thread-more"
          onClick={loadThreads}
          disabled={loading}
        >
          {loading ? "Loading threads…" : failed ? "Retry loading threads" : "Load more threads"}
        </Button>
      )}
    </div>
  );
}

function ThreadTitle({ title }: { title: string }) {
  const { pending } = useLinkStatus();
  return <span data-pending={pending || undefined}>{title}</span>;
}
