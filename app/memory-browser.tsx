"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { ChevronDown, History, Search } from "lucide-react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { NativeSelect } from "../components/ui/native-select";
import { Textarea } from "../components/ui/textarea";
import type { MemoryPage, Origin, VisibleMemory } from "../lib/memory-store";
import { memorySources, memoryTopics } from "../lib/memory-topics";

type Actions = {
  searchAction: (form: FormData) => Promise<MemoryPage>;
  originAction: (form: FormData) => Promise<Origin[]>;
  editAction: (form: FormData) => Promise<string | void>;
  removeAction: (form: FormData) => Promise<string | void>;
  resumeAction: (form: FormData) => Promise<string | void>;
};
type Filters = { query: string; topic: string; source: string; page: number; paused?: boolean };
const initial: Filters = { query: "", topic: "", source: "", page: 0 };
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([key, text]) => (
    <option key={key} value={key}>
      {text}
    </option>
  ));

export function MemoryBrowser({
  editable,
  profile,
  zone,
  overview,
  searchAction,
  originAction,
  editAction,
  removeAction,
  resumeAction,
}: Actions & {
  editable: boolean;
  profile: string;
  zone: string;
  overview: VisibleMemory[];
}) {
  const [mode, setMode] = useState<"overview" | "recent" | "search" | "paused">("overview");
  const pausedCount = overview[0]?.paused_count ?? 0;
  const [filters, setFilters] = useState(initial);
  const [page, setPage] = useState<MemoryPage>();
  const [expanded, setExpanded] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [origins, setOrigins] = useState<Origin[]>();
  const [loading, start] = useTransition();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ text: string; index: number }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const visible =
    mode === "overview"
      ? Object.keys(memoryTopics).flatMap((topic) => overview.filter((fact) => fact.topic === topic))
      : (page?.items ?? []);
  // A changed memory may move to the start of the list or leave the results.
  // Keep feedback at the row where the member was working.
  const near = notice && visible[Math.min(notice.index, visible.length - 1)]?.id;
  const active = visible.some((fact) => expanded === fact.id + "-" + fact.version);
  const feedback =
    error || notice ? (
      <p
        ref={message}
        tabIndex={-1}
        className={error ? "field-error" : "save-status"}
        role={error ? "alert" : "status"}
      >
        {error || notice?.text}
      </p>
    ) : null;

  useEffect(() => {
    if (loading || !message.current) return;
    const focused = document.activeElement;
    if (focused === document.body || message.current.closest(".memory-facts")?.contains(focused)) {
      message.current.focus({ preventScroll: true });
      message.current.scrollIntoView({ block: "nearest" });
    }
  }, [loading, notice, error]);

  const date = new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: zone,
  });
  const detail = (key?: string) => {
    setExpanded(key);
    setEditing(false);
    setOrigins(undefined);
    setError("");
    setNotice(undefined);
  };
  const submit = (action: () => Promise<void>) => {
    setError("");
    start(async () => {
      try {
        await action();
      } catch {
        setError("Couldn’t finish that request. Please try again.");
      }
    });
  };
  async function load(next: Filters): Promise<void> {
    const form = new FormData();
    form.set("profile", profile);
    for (const [k, v] of Object.entries(next)) form.set(k, String(v));
    const result = await searchAction(form);
    if (next.page > 0 && !result.items.length) return load({ ...next, page: next.page - 1 });
    setFilters(next);
    setPage(result);
  }
  function browse(next: typeof mode, values = initial) {
    detail();
    setPage(undefined);
    setMode(next);
    setFilters(values);
    if (next !== "overview") submit(() => load(values));
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "start" });
  }
  function row(fact: VisibleMemory) {
    const key = fact.id + "-" + fact.version;
    const open = expanded === key;
    const mayUndo = mode === "recent" && fact.source === "automatic" && fact.version === 1 && fact.has_evidence;
    function target(form = new FormData()) {
      form.set("profile", profile);
      form.set("id", fact.id);
      form.set("version", String(fact.version));
      form.set("identityRevision", String(fact.profile_revision));
      form.set("rulesRevision", String(fact.rules_revision));
      return form;
    }
    function change(kind: "edit" | "remove" | "resume", form?: FormData) {
      submit(async () => {
        const action = kind === "edit" ? editAction : kind === "resume" ? resumeAction : removeAction;
        const problem = await action(target(form));
        if (problem) {
          setError(problem);
          return;
        }
        detail();
        setNotice({
          text:
            kind === "remove"
              ? "Removed from memory. Your chats are still there."
              : kind === "resume"
                ? "Sammy can use this memory again."
                : fact.paused
                  ? "Memory updated. It’s still paused."
                  : "Memory updated.",
          index: visible.indexOf(fact),
        });
        if (mode !== "overview") {
          setPage(undefined);
          await load(filters);
        }
      });
    }
    return (
      <li className="memory-row" key={key}>
        {near === fact.id && feedback}
        <button
          type="button"
          className="memory-toggle"
          aria-expanded={open}
          disabled={loading}
          onClick={() => detail(open ? undefined : key)}
        >
          <span>
            {fact.paused && <small className="memory-recency">Paused</small>}
            {mode === "recent" && (
              <small className="memory-recency">
                {fact.version > 1 ? "Updated" : "Saved"} · {date.format(fact.updated_at)}
              </small>
            )}
            {fact.text}
          </span>
          <ChevronDown size={16} aria-hidden />
        </button>
        {open && (
          <div className="memory-detail form-stack">
            <p className="item-meta">
              {memorySources[fact.source]} · {date.format(fact.updated_at)}
            </p>
            {fact.private_google && <p className="muted">Kept out of Sammy’s conversation context.</p>}
            {fact.paused && (
              <p className="muted">
                Your profile changed. Sammy won’t use this saved fact unless you choose to use it again. Check
                for old names, pronouns or age details first. Editing keeps it paused.
              </p>
            )}
            {!fact.has_evidence || fact.private_google ? (
              <p className="muted">Source unavailable</p>
            ) : origins ? (
              origins.length ? (
                origins.map((origin, index) => (
                  <blockquote key={index}>
                    <small>
                      {origin.kind === "speech" ? "Call" : origin.voice_note ? "Voice note" : "Chat"} ·{" "}
                      {date.format(origin.time)}
                    </small>
                    <p>{origin.text}</p>
                  </blockquote>
                ))
              ) : (
                <p className="muted">Source unavailable</p>
              )
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => submit(async () => setOrigins(await originAction(target())))}
              >
                Where this came from
              </Button>
            )}
            {loading && <p role="status">Working…</p>}
            {editing ? (
              <form
                className="form-stack"
                onChange={() => setError("")}
                onSubmit={(event) => {
                  event.preventDefault();
                  change("edit", new FormData(event.currentTarget));
                }}
              >
                <label>
                  Memory
                  <Textarea name="text" disabled={loading} defaultValue={fact.text} maxLength={400} required />
                </label>
                <label>
                  Topic
                  <NativeSelect name="topic" disabled={loading} defaultValue={fact.topic}>
                    {options(memoryTopics)}
                  </NativeSelect>
                </label>
                {error && feedback}
                <div className="memory-actions">
                  <Button size="sm" type="submit" disabled={loading}>
                    Save change
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    variant="ghost"
                    disabled={loading}
                    onClick={() => setEditing(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <div className="memory-actions">
                  {fact.paused && editable && (
                    <Button size="sm" type="button" disabled={loading} onClick={() => change("resume")}>
                      Use this memory again
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    disabled={loading || !editable}
                    onClick={() => setEditing(true)}
                  >
                    Edit
                  </Button>
                  <Dialog>
                    <DialogTrigger asChild>
                      <Button size="sm" variant="outline" className="danger" type="button" disabled={loading}>
                        {mayUndo ? "Undo automatic save" : "Remove from memory"}
                      </Button>
                    </DialogTrigger>
                    <DialogContent className="settings-confirm">
                      <DialogHeader>
                        <DialogTitle>
                          {mayUndo ? "Undo this automatic save?" : "Remove this memory?"}
                        </DialogTitle>
                        <DialogDescription>
                          Sammy will forget this saved detail. Your past chats will stay as they are.
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <DialogClose asChild>
                          <Button variant="outline">Cancel</Button>
                        </DialogClose>
                        <DialogClose asChild>
                          <Button variant="destructive" onClick={() => change("remove")}>
                            Remove from memory
                          </Button>
                        </DialogClose>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                </div>
                {error && feedback}
              </>
            )}
          </div>
        )}
      </li>
    );
  }
  return (
    <div className="memory-facts" aria-busy={loading}>
      <h3 tabIndex={-1} ref={heading}>
        {mode === "overview"
          ? "Saved memories"
          : mode === "recent"
            ? "Recent changes"
            : mode === "paused"
              ? "Paused memories"
              : "All memories"}
      </h3>
      {pausedCount > 0 && (
        <p className="muted">
          After a profile change, older facts and memories you edited may pause. Review each one before letting
          Sammy use it again. Your messages stay in chat.
        </p>
      )}
      <div className="memory-actions">
        {mode !== "overview" && (
          <Button size="sm" type="button" variant="ghost" disabled={loading} onClick={() => browse("overview")}>
            Overview
          </Button>
        )}
        {mode !== "search" && (
          <Button size="sm" type="button" variant="outline" disabled={loading} onClick={() => browse("search")}>
            <Search aria-hidden />
            Search all memories
          </Button>
        )}
        {mode !== "recent" && (
          <Button size="sm" type="button" variant="ghost" disabled={loading} onClick={() => browse("recent")}>
            <History aria-hidden />
            Review changes
          </Button>
        )}
        {mode !== "paused" && pausedCount > 0 && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            disabled={loading}
            onClick={() => browse("paused", { ...initial, paused: true })}
          >
            Review paused memories ({pausedCount})
          </Button>
        )}
      </div>
      {mode === "search" && (
        <form
          className="form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            browse("search", {
              query: String(data.get("query")),
              source: String(data.get("source")),
              topic: String(data.get("topic")),
              page: 0,
            });
          }}
        >
          <Input
            aria-label="Search memories"
            name="query"
            type="search"
            maxLength={160}
            placeholder="Search by name or detail"
          />
          <div className="memory-actions">
            <NativeSelect aria-label="Topic" name="topic">
              <option value="">All topics</option>
              {options(memoryTopics)}
            </NativeSelect>
            <NativeSelect aria-label="Source" name="source">
              <option value="">All sources</option>
              {options(memorySources)}
            </NativeSelect>
            <Button type="submit" disabled={loading} size="sm">
              Search
            </Button>
          </div>
        </form>
      )}
      {loading && !active && <p role="status">Working…</p>}
      {!near && !active && feedback}
      {mode === "overview" ? (
        overview.length ? (
          Object.entries(memoryTopics).map(([topic, label]) => {
            const group = overview.filter((item) => item.topic === topic);
            return group.length ? (
              <div className="memory-group" key={topic}>
                <h4>{label}</h4>
                <ul>{group.map(row)}</ul>
              </div>
            ) : null;
          })
        ) : (
          <p className="muted">No saved details yet.</p>
        )
      ) : (
        page &&
        (page.items.length ? (
          <>
            <ul>{page.items.map(row)}</ul>
            {(page.more || filters.page > 0) && (
              <div className="memory-actions">
                <Button
                  size="sm"
                  type="button"
                  variant="outline"
                  disabled={!filters.page || loading}
                  onClick={() => browse(mode, { ...filters, page: filters.page - 1 })}
                >
                  Previous
                </Button>
                <span>Page {filters.page + 1}</span>
                <Button
                  size="sm"
                  type="button"
                  variant="outline"
                  disabled={!page.more || loading}
                  onClick={() => browse(mode, { ...filters, page: filters.page + 1 })}
                >
                  Next
                </Button>
              </div>
            )}
          </>
        ) : (
          <p className="muted">{mode === "paused" ? "No paused memories left." : "No memories found."}</p>
        ))
      )}
    </div>
  );
}
