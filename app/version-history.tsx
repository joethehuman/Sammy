"use client";

import { createContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Copy, History, RotateCcw } from "lucide-react";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import type { AssetVersion } from "../lib/revisable-assets";
import type { AssetRef } from "../lib/asset-reference";
import { historyChanged } from "./use-history-freshness";
import type { ChatAsset } from "./ask-about-asset";
import {
  chatFileArtifact,
  noteArtifact,
  savedMediaArtifact,
  type Artifact,
  type OpenArtifact,
} from "./artifact-preview";

type Selection = { asset: ChatAsset; trigger: HTMLElement; fork: boolean };
export const ShowVersions = createContext<((selection: Selection) => void) | null>(null);
type Page = { versions: AssetVersion[]; next: number | null };

function versionReader(profile: string, row: AssetVersion): Artifact {
  const id = row.ref.split(":")[1];
  const item = { id, title: row.title, favorite: row.favorite, source_url: null };
  const file = row.ref.startsWith("file:");
  const artifact = file
    ? chatFileArtifact(row.title, "/api/chat-files/" + id + "?profile=" + profile, row.format ?? undefined, {
        id,
        profile,
      })
    : row.kind === "note"
      ? noteArtifact(profile, item)
      : savedMediaArtifact(profile, item, row.kind === "pdf" ? "pdf" : "image");
  if (file && row.saved) artifact.saved = { profile, item: { id, kind: "file", favorite: row.favorite } };
  return { ...artifact, title: row.title + " · Version " + row.number };
}

// Keep the dialog mounted above the gallery. A successful restore can replace
// its originating tile before the POST response reaches the browser.
export function VersionHistoryHost({ open, children }: { open: OpenArtifact; children: ReactNode }) {
  const [selection, setSelection] = useState<Selection>();
  return (
    <ShowVersions.Provider value={setSelection}>
      {children}
      {selection && (
        <VersionHistory
          key={selection.asset.ref}
          selection={selection}
          open={open}
          close={() => setSelection(undefined)}
        />
      )}
    </ShowVersions.Provider>
  );
}

function VersionHistory({
  selection,
  open,
  close,
}: {
  selection: Selection;
  open: OpenArtifact;
  close: () => void;
}) {
  const { asset, trigger } = selection;
  const [rows, setRows] = useState<AssetVersion[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [before, setBefore] = useState<number>();
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState(false);
  const [target, setTarget] = useState<{ ref: AssetRef; operation: "fork" | "restore" } | null>(
    selection.fork ? { ref: asset.ref, operation: "fork" } : null,
  );
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const request = useRef<{ key: string; id: string } | null>(null);
  const opening = useRef(false);
  const submitting = useRef(false);
  const selected = rows.find((v) => v.ref === target?.ref);
  const fork = target?.operation === "fork";
  const project = (target?.ref ?? asset.ref).startsWith("file:");
  const copyLabel = project ? "Start new project" : "Make a copy";
  useEffect(() => {
    if (selection.fork) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ profile: asset.profile, asset: asset.ref });
    if (before) query.set("before", String(before));
    fetch("/api/asset-versions?" + query, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const page: Page = await response.json();
        if (controller.signal.aborted) return;
        setRows((previous) => (before ? [...previous, ...page.versions] : page.versions));
        setNext(page.next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailure(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [asset.profile, asset.ref, before, attempt, selection.fork]);

  async function submit() {
    if (!target || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    const data = { profile: asset.profile, ...target, title: fork ? name.trim() : undefined };
    const key = JSON.stringify(data);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    try {
      const response = await fetch("/api/asset-versions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...data, requestId: request.current.id }),
      });
      if (response.status === 404) {
        setError("This version is no longer available.");
        return;
      }
      const reply = await response.json();
      if (reply.error) {
        setError(reply.error);
        return;
      }
      if (!response.ok || !reply.ref) throw Error();
      historyChanged(asset.profile);
      setDone(
        fork
          ? "“" + reply.title + "” is in Saved. The original is unchanged."
          : "Restored as version " + reply.number + ". Earlier versions stay available.",
      );
    } catch {
      setError("Couldn’t confirm the change. Try again to check the same request.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !submitting.current) close();
      }}
    >
      <DialogContent
        className="version-dialog"
        aria-describedby="version-item-title"
        showCloseButton={!busy}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!opening.current && trigger.isConnected) trigger.focus({ preventScroll: true });
        }}
      >
        <DialogTitle className="flex items-center gap-2 pr-9">
          <History aria-hidden size={20} />
          {target ? (fork ? copyLabel : "Restore version") : "Version history"}
        </DialogTitle>
        <p id="version-item-title" className="version-item-title">
          {asset.title}
        </p>
        {done ? (
          <>
            <p role="status">{done}</p>
            <Button onClick={close}>Done</Button>
          </>
        ) : target ? (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <p>
              {selected ? "Version " + selected.number + ". " : ""}
              {fork
                ? "The copy will have its own history." +
                  (asset.kind === "game" ? " It starts with fresh game progress." : "")
                : "This becomes a new latest version. Earlier versions stay available." +
                  (asset.kind === "game" ? " It includes any progress saved on this version." : "")}
            </p>
            {fork && (
              <label className="grid gap-2 text-sm">
                {project ? "Project name" : "Copy name"}
                <Input
                  maxLength={80}
                  value={name}
                  disabled={busy}
                  autoFocus
                  placeholder="Use the original name with “copy”"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                disabled={busy}
                type="button"
                variant="outline"
                onClick={() => {
                  if (selection.fork) close();
                  else {
                    setTarget(null);
                    setError("");
                    setName("");
                  }
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "Saving…" : fork ? "Create copy" : "Restore"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="version-scroll">
            {rows.map((row, index) => (
              <div key={row.ref} className="version-entry">
                <button
                  type="button"
                  className="version-open"
                  aria-label={"Open version " + row.number}
                  onClick={() => {
                    opening.current = true;
                    close();
                    open(versionReader(asset.profile, row), trigger);
                  }}
                >
                  <span>
                    <span className="version-label">
                      Version {row.number}
                      {index === 0 && <span className="version-latest">Latest</span>}
                    </span>
                    <span className="version-date">
                      {new Date(row.createdAt).toLocaleString(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                      {row.progress && " · Saved progress"}
                    </span>
                    <span className="version-summary">{row.summary || row.title}</span>
                  </span>
                  <ChevronRight size={18} aria-hidden />
                </button>
                {row.saved && (
                  <div className="version-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setTarget({ ref: row.ref, operation: "fork" })}
                    >
                      <Copy />
                      {row.ref.startsWith("file:") ? "Start new project" : "Make a copy"}
                    </Button>
                    {index > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setTarget({ ref: row.ref, operation: "restore" })}
                      >
                        <RotateCcw />
                        Restore
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ))}
            {loading ? (
              <p role="status">Loading versions…</p>
            ) : failure ? (
              <div role="alert">
                Couldn’t load versions.{" "}
                <Button
                  variant="outline"
                  onClick={() => {
                    setFailure(false);
                    setLoading(true);
                    retry((n) => n + 1);
                  }}
                >
                  Try again
                </Button>
              </div>
            ) : next ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setLoading(true);
                  setBefore(next);
                }}
              >
                Earlier versions
              </Button>
            ) : !rows.length ? (
              <p role="status">No available versions.</p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
