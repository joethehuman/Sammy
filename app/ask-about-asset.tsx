"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { BrowserReceipt } from "../lib/send-browser-turn";
import { useParams, useRouter } from "next/navigation";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "../components/ui/dialog";
import { NativeSelect } from "../components/ui/native-select";
import { Textarea } from "../components/ui/textarea";
import { hasAssetVersions, type AssetKind, type AssetRef, type AssetSelection } from "../lib/asset-reference";
import { workspaceNotice } from "../lib/workspace-notices";
import { ProfileActivity } from "./profile-activity";
import { historyChanged } from "./use-history-freshness";

type Version = AssetSelection & { createdAt: string; number: number; parent: AssetRef | null };
type Versions = { versions: Version[]; original: AssetRef | null };
export type ChatAsset = AssetSelection & { kind: AssetKind; profile: string };

// A follow-up inside the open conversation can attach to the stream
// immediately. From Saved, the destination chat still loads normally.
export const AssetReply = createContext<
  ((profile: string, question: string, receipt: BrowserReceipt) => boolean) | null
>(null);

export function AskAboutAsset({ asset, close }: { asset: ChatAsset; close: () => void }) {
  const router = useRouter();
  const accept = useContext(AssetReply);
  const { quiet } = useContext(ProfileActivity);
  const route = useParams<{ thread?: string[] }>();
  const [ref, setRef] = useState(asset.ref);
  const [versions, setVersions] = useState<Versions>();
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const last = useRef<{ ref: AssetRef; question: string; turn: string }>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (!hasAssetVersions(asset.kind)) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ profile: asset.profile, asset: asset.ref });
    void fetch("/api/asset-versions?" + query, { signal: controller.signal })
      .then((response) => (response.ok ? (response.json() as Promise<Versions>) : undefined))
      .then((result) => {
        if (result && !controller.signal.aborted) setVersions(result);
      })
      .catch(() => {
        /* The selected file can be sent without version history. */
      });
    return () => controller.abort();
  }, [asset.kind, asset.profile, asset.ref]);

  async function send() {
    if (quiet || submitting.current || !question.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    const text = question.trim();
    const turn =
      last.current?.question === text && last.current.ref === ref ? last.current.turn : crypto.randomUUID();
    last.current = { ref, question: text, turn };
    const form = new FormData();
    form.set("profile", asset.profile);
    form.set("assetRef", ref);
    form.set("question", text);
    form.set("turn", turn);
    if (route.thread?.length === 1) form.set("conversation", route.thread[0]);
    try {
      const response = await fetch("/api/chat-turns", { method: "POST", body: form });
      if (response.status === 401 || response.status === 404) {
        setError("Check that you’re signed in to the right profile, then try again.");
        return;
      }
      if (!response.ok) throw new Error();
      const { href, accepted } = (await response.json()) as { href: string; accepted?: BrowserReceipt };
      const target = new URL(href, window.location.origin);
      if (target.origin !== window.location.origin) throw new Error();
      if (target.searchParams.has("notice")) {
        historyChanged(asset.profile);
        setError(
          workspaceNotice(target.searchParams.get("notice") ?? "") ?? "Sammy couldn’t accept that message yet.",
        );
        return;
      }
      const attached = accepted?.id === turn && accept?.(asset.profile, text, accepted);
      historyChanged(asset.profile);
      close();
      if (!attached) router.push(target.pathname + target.search, { scroll: false });
    } catch {
      setError("Couldn’t confirm the send. Check your connection and retry the same message.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting.current) close();
      }}
    >
      <DialogContent className="sm:max-w-lg" aria-describedby="ask-asset-title">
        <DialogTitle>Ask Sammy about this</DialogTitle>
        <p id="ask-asset-title" className="truncate text-sm text-muted-foreground" title={asset.title}>
          {asset.title}
        </p>
        {quiet ? (
          <p className="muted" role="status">
            Quiet hours are on. You can ask Sammy when he’s back.
          </p>
        ) : (
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {versions && versions.versions.length > 1 && (
              <label className="grid gap-2 text-sm">
                Version
                <NativeSelect
                  value={ref}
                  disabled={busy}
                  onChange={(event) => setRef(event.target.value as AssetRef)}
                >
                  {!versions.versions.some((v) => v.ref === asset.ref) && (
                    <option value={asset.ref}>Selected version</option>
                  )}
                  {versions.versions.map((version, index) => (
                    <option key={version.ref} value={version.ref}>
                      Version {version.number}
                      {index === 0 ? " (latest)" : ""} · {new Date(version.createdAt).toLocaleString()}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            <Textarea
              aria-label="Message for Sammy"
              autoFocus
              rows={3}
              required
              maxLength={1800}
              placeholder="What would you like Sammy to check or change?"
              value={question}
              disabled={busy}
              onChange={(event) => setQuestion(event.target.value)}
            />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy || !question.trim()} className="justify-self-end">
              {busy ? "Sending…" : "Send"}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
