"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { Button } from "../components/ui/button";
import { VersionHistoryHost } from "./version-history";
import { listenSavedChange } from "./asset-menu";
import { Dialog } from "../components/ui/dialog";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../components/ui/resizable";
import {
  ArtifactDialog,
  ArtifactFileIcon,
  ReaderContents,
  type ReaderArtifact,
  type OpenArtifact,
} from "./artifact-preview";

const narrow = "(max-width: 1020px)";
const touchTablet = "(any-pointer: coarse) and (max-width: 1440px)";
function subscribe(change: () => void) {
  const media = window.matchMedia(narrow);
  const touch = window.matchMedia(touchTablet);
  media.addEventListener("change", change);
  touch.addEventListener("change", change);
  return () => {
    media.removeEventListener("change", change);
    touch.removeEventListener("change", change);
  };
}

export function AssetWorkspace({
  className,
  panelClass,
  panelId,
  children,
  savedVersion,
}: {
  savedVersion?: string;
  className: string;
  panelClass: string;
  panelId: string;
  children: (
    open: OpenArtifact,
    selected: ReaderArtifact | undefined,
    navigate: (href: string, replace?: boolean) => void,
  ) => ReactNode;
}) {
  const [asset, setAsset] = useState<ReaderArtifact>();
  const modal = useSyncExternalStore(
    subscribe,
    () =>
      window.matchMedia(narrow).matches || (asset?.kind === "game" && window.matchMedia(touchTablet).matches),
    () => false,
  );
  const entry = useRef<string>(undefined);
  const last = useRef<ReaderArtifact>(undefined);
  const trigger = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useId();
  const origin = useRef("");
  const readerUrl = useRef("");
  const active = useRef(false);
  const scroll = useRef<{ element: HTMLElement; top: number } | undefined>(undefined);
  function restoreScroll() {
    const saved = scroll.current;
    if (saved)
      requestAnimationFrame(() => {
        saved.element.scrollTop = saved.top;
      });
  }
  function focusTrigger() {
    trigger.current?.focus({ preventScroll: true });
  }
  function close() {
    if (entry.current && history.state?.assetReader === entry.current) history.back();
    else {
      setAsset(undefined);
      focusTrigger();
    }
  }
  useLayoutEffect(() => {
    // A retained workspace can reopen on a different browser history entry.
    if (active.current && history.state?.assetReader !== entry.current) {
      active.current = false;
      setAsset(undefined);
    }
  }, []);
  useEffect(() => {
    function pop() {
      const showing = entry.current && history.state?.assetReader === entry.current;
      setAsset(showing ? last.current : undefined);
      if (!showing && active.current) {
        if (location.href === origin.current && readerUrl.current !== origin.current)
          history.replaceState(null, "", readerUrl.current);
        focusTrigger();
        restoreScroll();
      }
      active.current = Boolean(showing);
    }
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  useEffect(() => {
    if (!asset || modal) return;
    heading.current?.focus({ preventScroll: true });
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [asset?.href, modal]);
  useEffect(
    () =>
      listenSavedChange((change) => {
        const previous = last.current;
        if (
          !previous?.saved ||
          previous.saved.item.id !== change.item.id ||
          previous.saved.item.kind !== change.item.kind ||
          previous.saved.profile !== change.profile
        )
          return;
        if (change.deleted) {
          last.current = undefined;
          if (active.current) close();
        } else {
          const updated = {
            ...previous,
            saved: { ...previous.saved, item: { ...previous.saved.item, favorite: change.item.favorite } },
          };
          last.current = updated;
          if (active.current) setAsset(updated);
        }
      }),
    [],
  );
  // A filter or a new card can move the selection off the current page.
  // Only a scoped lookup can tell whether the open copy is still available.
  const selected = asset?.saved;
  useEffect(() => {
    if (!savedVersion || !selected) return;
    const { profile, item } = selected;
    const controller = new AbortController();
    const query = new URLSearchParams({ profile, ids: item.id });
    void fetch("/api/saved?" + query, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok && ![401, 403, 404].includes(response.status)) return;
        const page: import("../lib/family-content").SavedPage | undefined = response.ok
          ? await response.json()
          : undefined;
        if (controller.signal.aborted || last.current?.saved !== selected) return;
        const current = page?.items.find((row) => row.id === item.id && row.kind === item.kind);
        if (!current || current.status !== "ready") {
          last.current = undefined;
          if (active.current) close();
        } else if (current.favorite !== item.favorite) {
          const updated = { ...last.current, saved: { profile, item: current } };
          last.current = updated;
          if (active.current) setAsset(updated);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [savedVersion, selected]);
  const open = useCallback<OpenArtifact>((item, element) => {
    if (!entry.current || history.state?.assetReader !== entry.current) {
      origin.current = readerUrl.current = location.href;
      const viewport = element.closest<HTMLElement>(".saved-library-scroll, .chat-scroll");
      scroll.current = viewport ? { element: viewport, top: viewport.scrollTop } : undefined;
      entry.current = crypto.randomUUID();
      history.pushState({ assetReader: entry.current }, "");
    }
    const image = element.querySelector("img");
    if (item.thumbnailHref && image?.complete && image.naturalWidth) item = { ...item, tileImage: image };
    active.current = true;
    last.current = item;
    trigger.current = element;
    setAsset(item);
  }, []);
  function navigate(href: string, replace = false) {
    if (active.current) {
      history.replaceState({ assetReader: entry.current }, "", href);
      readerUrl.current = location.href;
    } else if (replace) history.replaceState(null, "", href);
    else history.pushState(null, "", href);
  }
  return (
    <VersionHistoryHost open={open}>
      <ResizablePanelGroup className={className} orientation="horizontal">
        <ResizablePanel id={panelId} className={panelClass} minSize={asset && !modal ? 320 : 0}>
          {children(open, asset, navigate)}
        </ResizablePanel>
        {asset &&
          (modal ? (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open) close();
              }}
            >
              <ArtifactDialog
                artifact={asset}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  focusTrigger();
                }}
              />
            </Dialog>
          ) : (
            <>
              <ResizableHandle aria-label="Resize file preview" />
              <ResizablePanel id="deliverable" defaultSize="48%" minSize={300} maxSize="72%">
                <aside data-kind={asset.kind} className="chat-preview-pane" aria-labelledby={title}>
                  <ReaderContents
                    key={asset.href}
                    artifact={asset}
                    heading={
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label="Close preview"
                          onClick={close}
                        >
                          <X />
                        </Button>
                        <div className="artifact-name">
                          <ArtifactFileIcon kind={asset.kind} />
                          <h2 ref={heading} id={title} tabIndex={-1} title={asset.title}>
                            {asset.title}
                          </h2>
                        </div>
                      </>
                    }
                  />
                </aside>
              </ResizablePanel>
            </>
          ))}
      </ResizablePanelGroup>
    </VersionHistoryHost>
  );
}
