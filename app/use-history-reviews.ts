"use client";

import { useEffect, useEffectEvent } from "react";

export function useHistoryReviews<Row extends { id: string }>(
  query: string,
  ids: string[],
  limit: number,
  merge: (requested: string[], items: Row[]) => void,
  savedVersion?: string,
) {
  const getIds = useEffectEvent(() => ids);
  const apply = useEffectEvent(merge);
  const enabled = ids.length > 0;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let busy = false;
    let next = 0;
    async function refresh() {
      if (document.hidden || busy) return;
      const pending = getIds();
      if (!pending.length) return;
      const start = next % pending.length;
      const requested = pending.slice(start, start + limit);
      next = start + requested.length;
      busy = true;
      try {
        const params = new URLSearchParams(query);
        params.set("reviews", requested.join(","));
        const response = await fetch(`/api/conversations?${params}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) return;
        const page: { items: Row[] } = await response.json();
        if (!controller.signal.aborted) apply(requested, page.items);
      } catch {
        // The next poll will retry a disconnected browser.
      } finally {
        busy = false;
      }
    }
    // A Saved change supersedes any older response already in flight.
    if (savedVersion) void refresh();
    const timer = window.setInterval(refresh, 2200);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, limit, query, savedVersion]);
}
