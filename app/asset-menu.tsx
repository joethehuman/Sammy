"use client";

import { useContext, useRef, useState } from "react";
import { ShowVersions } from "./version-history";
import { Copy, History, Download, Ellipsis, Globe, MessageSquare, Share, Star, Trash2 } from "lucide-react";
import type { SavedItem, SavedMenuItem } from "../lib/family-content";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { AskAboutAsset, type ChatAsset } from "./ask-about-asset";
import type { Artifact } from "./artifact-preview";
import { deleteProjectVersion, removeSavedItem, setSavedFavorite } from "./content-actions";

export type SavedChange = { profile: string; item: SavedMenuItem; deleted: boolean; permanent?: boolean };
export function listenSavedChange(callback: (change: SavedChange) => void) {
  const handler = (event: Event) => callback((event as CustomEvent<SavedChange>).detail);
  window.addEventListener("saved-item-change", handler);
  return () => window.removeEventListener("saved-item-change", handler);
}

export function AssetMenu({
  asset,
  item,
  profile,
  chip = false,
  title = asset?.title ?? item?.title ?? "",
}: {
  asset: Artifact | null;
  item?: SavedItem;
  profile?: string;
  title?: string;
  chip?: boolean;
}) {
  const showVersions = useContext(ShowVersions);
  const trigger = useRef<HTMLButtonElement>(null);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [copy, setCopy] = useState<File>();
  const saved = item ?? asset?.saved?.item;
  const owner = profile ?? asset?.saved?.profile;
  const link = item?.kind === "link" ? item.url : null;
  const reference: ChatAsset | undefined =
    asset?.reference ??
    (link && item && owner ? { ref: `media:${item.id}`, kind: "link", profile: owner, title } : undefined);

  function history(fork: boolean) {
    if (reference && trigger.current)
      showVersions?.({ asset: { ...reference, title }, trigger: trigger.current, fork });
  }

  async function mutate(deleted: boolean) {
    if (!saved || !owner || busy) return;
    const text =
      saved.kind === "file"
        ? "Remove “" + title + "” from Saved? The thread will keep its file."
        : "Delete “" + title + "”?";
    if (deleted && !window.confirm(text)) return;
    setBusy(true);
    const form = new FormData();
    form.set("profile", owner);
    form.set("id", saved.id);
    form.set("kind", saved.kind);
    try {
      const updated = deleted ? saved : { ...saved, favorite: !saved.favorite };
      if (deleted) await removeSavedItem(form);
      else {
        form.set("favorite", String(updated.favorite));
        await setSavedFavorite(form);
      }
      window.dispatchEvent(
        new CustomEvent<SavedChange>("saved-item-change", {
          detail: { profile: owner, item: updated, deleted },
        }),
      );
    } catch {
      setMessage("Couldn’t update this item. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteVersion() {
    if (!saved || !owner || saved.kind !== "file" || busy) return;
    if (
      !window.confirm(
        "Permanently delete this version of “" +
          title +
          "”? This removes all files delivered together, their editable source and any game progress from Saved and chat. Matching downloads are removed from review history. Other versions stay. This can’t be undone.",
      )
    )
      return;
    const form = new FormData();
    form.set("profile", owner);
    form.set("id", saved.id);
    form.set("confirm", "delete-version");
    setBusy(true);
    try {
      const ids = await deleteProjectVersion(form);
      if (!ids) {
        setMessage("This version is no longer available in Saved.");
        return;
      }
      if (!ids.length) {
        setMessage("Sammy is still working on this project. Wait until it finishes to delete this version.");
        return;
      }
      for (const id of ids)
        window.dispatchEvent(
          new CustomEvent<SavedChange>("saved-item-change", {
            detail: { profile: owner, item: { ...saved, id }, deleted: true, permanent: true },
          }),
        );
    } catch {
      setMessage("Couldn’t confirm deletion. Reopen Saved to check this version.");
    } finally {
      setBusy(false);
    }
  }

  async function share(prepared?: File) {
    if (busy) return;
    setBusy(true);
    try {
      if (link) {
        if (navigator.share) await navigator.share({ title, url: link });
        else {
          await navigator.clipboard.writeText(link);
          setMessage("Link copied.");
        }
        return;
      }
      if (!asset) return;
      if (!navigator.share) {
        if (asset.kind === "note" && navigator.clipboard?.writeText) {
          const response = await fetch(asset.download, { cache: "no-store" });
          if (!response.ok) throw new Error();
          await navigator.clipboard.writeText(await response.text());
          setMessage("Note copied as Markdown.");
        } else setMessage("Download a copy to share.");
        return;
      }
      let file = prepared;
      if (!file) {
        const response = await fetch(asset.download, { cache: "no-store" });
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        const disposition = response.headers.get("Content-Disposition") ?? "";
        const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
        const name = encoded
          ? decodeURIComponent(encoded)
          : /filename="([^"]+)"/i.exec(disposition)?.[1] || asset.filename;
        file = new File([blob], name, { type: blob.type.split(";")[0] });
        if (!navigator.canShare?.({ files: [file] })) {
          setMessage("Download a copy to share.");
          return;
        }
        if (navigator.userActivation && !navigator.userActivation.isActive) {
          setCopy(file);
          setMessage("Your copy is ready to share.");
          return;
        }
      }
      await navigator.share({ title, files: [file] });
      setCopy(undefined);
      setMessage("");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setMessage("Couldn’t share this copy. Try downloading it.");
    } finally {
      setBusy(false);
    }
  }

  if (!asset?.download && !link && !saved && !reference) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            className={chip ? "chat-file-options" : item ? "saved-options" : "reader-options"}
            aria-label={`Options for ${title}`}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          collisionPadding={8}
          className="asset-menu"
          onCloseAutoFocus={(event) => {
            if (ask) event.preventDefault();
          }}
        >
          {reference && (
            <DropdownMenuItem onSelect={() => setAsk(true)}>
              <MessageSquare />
              Ask Sammy about this
            </DropdownMenuItem>
          )}
          {showVersions && saved && reference && reference.kind !== "link" && (
            <>
              <DropdownMenuItem onSelect={() => history(false)}>
                <History />
                Version history
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => history(true)}>
                <Copy />
                {saved.kind === "file" ? "Start new project" : "Make a copy"}
              </DropdownMenuItem>
            </>
          )}
          {(asset?.download || link) && (
            <DropdownMenuItem onSelect={() => void share()}>
              <Share />
              Share a Copy
            </DropdownMenuItem>
          )}
          {asset?.download && (
            <DropdownMenuItem asChild>
              <a href={asset.download} download>
                <Download />
                Download
              </a>
            </DropdownMenuItem>
          )}
          {saved && (
            <DropdownMenuItem onSelect={() => void mutate(false)}>
              <Star fill={saved.favorite ? "currentColor" : "none"} />
              {saved.favorite ? "Remove from Favorites" : "Add to Favorites"}
            </DropdownMenuItem>
          )}
          {saved?.source_url && (
            <DropdownMenuItem asChild>
              <a href={saved.source_url} target="_blank" rel="noreferrer">
                <Globe />
                Image source
              </a>
            </DropdownMenuItem>
          )}
          {saved && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="saved-remove" onSelect={() => void mutate(true)}>
                <Trash2 />
                {saved.kind === "file" ? "Remove from Saved" : "Delete"}
              </DropdownMenuItem>
              {saved.kind === "file" && (
                <DropdownMenuItem className="saved-remove" onSelect={() => void deleteVersion()}>
                  <Trash2 />
                  Delete this version…
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {ask && reference && <AskAboutAsset asset={{ ...reference, title }} close={() => setAsk(false)} />}
      <Dialog
        open={Boolean(message)}
        onOpenChange={(value) => {
          if (!value) {
            setMessage("");
            setCopy(undefined);
          }
        }}
      >
        {message && (
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{title}</DialogTitle>
            <p role="status">{message}</p>
            {copy ? (
              <Button disabled={busy} onClick={() => void share(copy)}>
                <Share />
                Share a Copy
              </Button>
            ) : (
              asset?.download && (
                <Button asChild variant="outline">
                  <a href={asset.download} download>
                    <Download />
                    Download
                  </a>
                </Button>
              )
            )}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
