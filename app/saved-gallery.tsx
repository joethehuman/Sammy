"use client";

import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { BookMarked, LayoutGrid, List, Search } from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import type { SavedCursor, SavedItem, SavedPage } from "../lib/family-content";
import { savedFilter, savedFilters as filters, type SavedFilter } from "../lib/saved-filters";
import { historyChanged, useHistoryFreshness } from "./use-history-freshness";
import { listenSavedChange } from "./asset-menu";
import { AssetWorkspace } from "./asset-workspace";
import { SavedViewQuery } from "./saved-view-query";
import { SavedItemCard } from "./saved-item-card";

const itemKey = (item: Pick<SavedItem, "id" | "kind">) => `${item.kind}:${item.id}`;

async function fetchSaved(
  query: URLSearchParams,
  signal: AbortSignal,
  before?: SavedCursor,
): Promise<SavedPage> {
  if (before) {
    query.set("at", before.at);
    query.set("id", before.id);
    query.set("cursorKind", before.kind);
  }
  const response = await fetch(`/api/saved?${query}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Saved items unavailable");
  return response.json();
}

export function SavedGallery({
  initial,
  initialKind,
  profile,
  baseUrl,
  heading,
  timeZone,
}: {
  timeZone: string;
  heading: React.ReactNode;
  initial: SavedPage;
  initialKind: SavedFilter;
  profile: string;
  baseUrl: string;
}) {
  const date = useMemo(() => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone }), [timeZone]);
  const viewport = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef(0);
  const anchor = useRef<{ key: string; top: number } | undefined>(undefined);
  function keepPlace() {
    const pane = viewport.current;
    if (!pane || pane.scrollTop < 80) return;
    const top = pane.getBoundingClientRect().top;
    const card = [...pane.querySelectorAll<HTMLElement>("[data-saved-key]")].find(
      (el) => el.getBoundingClientRect().bottom > top,
    );
    if (card?.dataset.savedKey)
      anchor.current = { key: card.dataset.savedKey, top: card.getBoundingClientRect().top };
  }
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element) element.scrollTop = scrollPosition.current;
  }, []);
  const routeParams = useSearchParams();
  const savedQuery = useContext(SavedViewQuery);
  const params = savedQuery === null ? routeParams : new URLSearchParams(savedQuery);
  const active = savedFilter(params.get("kind"));
  const list = params.get("layout") === "list";
  const [search, setSearch] = useState("");
  const [text, setText] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setText(search.trim()), search.trim() ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [search]);
  const query = new URLSearchParams({ profile, kind: active, q: text }).toString();
  const useInitial = active === initialKind && !text;
  const [results, setResults] = useState<{ query: string; page: SavedPage | null; pages: number }>();
  const [updates, setUpdates] = useState<Record<string, Partial<SavedItem> | null>>({});
  const [retry, setRetry] = useState(0);
  const [failedMore, setFailedMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const moreRequest = useRef<AbortController | null>(null);
  const visited = useRef(false);
  const current = results?.query === query ? results : undefined;
  const first = current ? current.page : useInitial ? initial : undefined;
  const next = first?.next;
  useLayoutEffect(() => {
    const place = anchor.current,
      pane = viewport.current;
    anchor.current = undefined;
    if (!place || !pane) return;
    const row = pane.querySelector<HTMLElement>(`[data-saved-key="${place.key}"]`);
    if (row) {
      pane.scrollTop += row.getBoundingClientRect().top - place.top;
      scrollPosition.current = pane.scrollTop;
    }
  }, [first]);
  const items = new Map(first?.items.map((item) => [itemKey(item), item]));
  const visible = [...items].flatMap(([key, item]) => {
    const update = updates[key];
    const current = update ? { ...item, ...update } : item;
    return update === null || (active === "favorites" && !current.favorite) ? [] : [current];
  });

  useEffect(
    () =>
      listenSavedChange((change) => {
        if (change.profile !== profile) return;
        const key = itemKey(change.item);
        setUpdates((previous) => ({
          ...previous,
          [key]:
            change.deleted || previous[key] === null
              ? null
              : { ...previous[key], favorite: change.item.favorite },
        }));
        setRetry((value) => value + 1);
      }),
    [profile],
  );
  // A committed save on a handheld or another web process wakes an open
  // gallery. The shared low-frequency poll covers offline or buffered SSE.
  const [announced, setAnnounced] = useState("0");
  const announce = useEffectEvent((value?: string) => {
    if (!value || !/^\d+$/.test(value) || (first && BigInt(value) <= BigInt(first.version ?? "0"))) return;
    setAnnounced((old) => (BigInt(value) > BigInt(old) ? value : old));
  });
  useHistoryFreshness(profile, undefined, false, async (_version, signal, _profile, state) => {
    if (!signal.aborted) announce(state.saved);
  });
  useEffect(() => {
    let events: EventSource | undefined;
    function connect() {
      events?.close();
      if (document.hidden) return;
      if (typeof EventSource === "undefined") {
        historyChanged(profile);
        return;
      }
      events = new EventSource("/api/saved/events?" + new URLSearchParams({ profile }));
      events.onmessage = (event) => announce(event.data);
    }
    connect();
    document.addEventListener("visibilitychange", connect);
    return () => {
      events?.close();
      document.removeEventListener("visibilitychange", connect);
    };
  }, [profile]);

  const loadedPages = useEffectEvent(() => current?.pages ?? 1);
  const loaded = useEffectEvent(() =>
    results?.query === query ? results.page : useInitial ? initial : undefined,
  );
  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    const seeded = !visited.current && useInitial;
    const changed = previous.current !== query;
    previous.current = query;
    visited.current = true;
    const existing = loaded();
    setFailedMore(false);
    setLoadingMore(false);
    const controller = new AbortController();
    let backoff: number | undefined;
    async function refresh() {
      setRefreshing(true);
      try {
        // Fetch up to four loaded pages per request. Reconcile the whole
        // visible range so a removed older card cannot survive a refresh.
        const limit = loadedPages();
        const range = (pages: number) => new URLSearchParams(query + "&pages=" + Math.min(4, pages));
        const page = await fetchSaved(range(limit), controller.signal);
        let pages = Math.min(4, limit);
        while (pages < limit && page.next) {
          const older = await fetchSaved(range(limit - pages), controller.signal, page.next);
          page.items.push(...older.items);
          page.next = older.next;
          pages += Math.min(4, limit - pages);
        }
        if (!controller.signal.aborted) {
          if (!changed) keepPlace();
          setResults({ query, page, pages });
          setUpdates({});
        }
      } catch {
        if (!controller.signal.aborted && !existing) setResults({ query, page: null, pages: 1 });
        if (!controller.signal.aborted && existing) {
          // Keep a usable gallery through a failed background refresh.
          backoff = window.setTimeout(() => setRetry((value) => value + 1), 8000);
        }
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    }
    // Activity reconnects this effect when the user comes back to Saved.
    if (!seeded) void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(backoff);
      moreRequest.current?.abort();
      moreRequest.current = null;
    };
  }, [query, retry, useInitial, announced]);

  async function more(before: SavedCursor) {
    if (!first || refreshing || moreRequest.current) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    setFailedMore(false);
    try {
      const page = await fetchSaved(new URLSearchParams(query), controller.signal, before);
      if (!controller.signal.aborted) {
        if (page.version !== first.version) setRetry((value) => value + 1);
        setResults({
          query,
          pages: (current?.pages ?? 1) + 1,
          page: { version: first.version, items: [...first.items, ...page.items], next: page.next },
        });
      }
    } catch {
      if (!controller.signal.aborted) setFailedMore(true);
    } finally {
      if (moreRequest.current === controller) {
        moreRequest.current = null;
        setLoadingMore(false);
      }
    }
  }

  function href(filter: SavedFilter, listMode: boolean) {
    const [path, search] = baseUrl.split("?");
    const params = new URLSearchParams(search);
    if (filter !== "all") params.set("kind", filter);
    if (listMode) params.set("layout", "list");
    return params.size ? path + "?" + params : path;
  }
  return (
    <AssetWorkspace
      savedVersion={first?.version}
      className="saved-workspace"
      panelClass="saved-library-panel"
      panelId="library"
    >
      {(open, selected, navigate) => (
        <div
          className="saved-library-scroll"
          ref={viewport}
          onScroll={(event) => {
            if (event.currentTarget.clientHeight) scrollPosition.current = event.currentTarget.scrollTop;
          }}
        >
          <div className="saved-library-content">
            {heading}
            <div className="saved-gallery" data-layout={list ? "list" : "tile"}>
              <div className="saved-toolbar">
                <label className="saved-search">
                  <Search aria-hidden="true" />
                  <Input
                    type="search"
                    aria-label="Search saved items"
                    placeholder="Search saved items"
                    maxLength={200}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </label>
                <div className="saved-layout" role="group" aria-label="Saved items layout">
                  {[
                    { name: "Tile", icon: LayoutGrid, listMode: false },
                    { name: "List", icon: List, listMode: true },
                  ].map(({ name, icon: Icon, listMode }) => (
                    <Button
                      key={name}
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={name + " view"}
                      title={name + " view"}
                      aria-pressed={list === listMode}
                      onClick={() => navigate(href(active, listMode), true)}
                    >
                      <Icon />
                    </Button>
                  ))}
                </div>
                <nav className="saved-filters" aria-label="Saved item type">
                  {(Object.keys(filters) as SavedFilter[]).map((filter) => (
                    <Button key={filter} variant="ghost" size="sm" asChild>
                      <Link
                        prefetch={false}
                        aria-label={filters[filter]}
                        href={href(filter, list)}
                        aria-current={active === filter ? "page" : undefined}
                        onNavigate={(event) => {
                          event.preventDefault();
                          if (filter !== active) navigate(href(filter, list));
                        }}
                      >
                        <span aria-hidden="true" className="saved-filter-label" data-label={filters[filter]}>
                          <span>{filters[filter]}</span>
                        </span>
                      </Link>
                    </Button>
                  ))}
                </nav>
              </div>
              {first === undefined ? (
                <p className="reader-pending" role="status">
                  Loading saved items…
                </p>
              ) : first === null ? (
                <div className="empty-row">
                  <p role="status">Couldn’t load saved items.</p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setResults(undefined);
                      setRetry((value) => value + 1);
                    }}
                  >
                    Try again
                  </Button>
                </div>
              ) : visible.length ? (
                <ul className="saved-grid" aria-label="Saved items">
                  {visible.map((item) => (
                    <SavedItemCard
                      key={itemKey(item)}
                      list={list}
                      date={date.format(new Date(item.created_at))}
                      item={item}
                      profile={profile}
                      onOpen={open}
                      selected={selected?.saved?.item.id === item.id && selected.saved.item.kind === item.kind}
                    />
                  ))}
                </ul>
              ) : (
                <div className="empty-row" role="status">
                  {text ? <Search /> : <BookMarked />}
                  <h2>
                    {text
                      ? "No matching items"
                      : active === "all"
                        ? "No saved items yet"
                        : active === "favorites"
                          ? "No favorites yet"
                          : active === "chromatic"
                            ? "No saved games yet"
                            : `No saved ${filters[active].toLowerCase()} yet`}
                  </h2>
                  {text ? (
                    <Button size="sm" variant="ghost" onClick={() => setSearch("")}>
                      Clear search
                    </Button>
                  ) : (
                    <p>
                      {active === "favorites"
                        ? "Choose Add to Favorites from an item’s menu."
                        : active === "file"
                          ? "PDFs and finished project files appear here."
                          : active === "chromatic"
                            ? "Ask Sammy to make a Game Boy Color game. Finished games appear here."
                            : "Ask Sammy to save a note, make an image, or create a printable PDF."}
                    </p>
                  )}
                </div>
              )}
              {next && (
                <Button
                  className="saved-more"
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loadingMore || refreshing}
                  onClick={() => void more(next)}
                >
                  {loadingMore ? "Loading items…" : failedMore ? "Retry loading items" : "Load more items"}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </AssetWorkspace>
  );
}
