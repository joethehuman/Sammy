"use client";

import { createContext, useEffect, useState, type ReactNode } from "react";
import type { TextFilePreview } from "../lib/text-file-preview";
import { workspaceLimit } from "../lib/workspace-files";
import type { PreviewRequest, PreviewResponse } from "./file-preview.worker";

type Preview = (href: string, ext: string, expanded: boolean, signal: AbortSignal) => Promise<TextFilePreview>;
export const FilePreviews = createContext<{
  preview: Preview;
  cached: (href: string, ext: string, expanded: boolean) => TextFilePreview | undefined;
} | null>(null);

function createPreviewQueue() {
  const results = new Map<string, TextFilePreview>();
  // Keep recent authorized downloads in this workspace so expanding a tile only needs a new parse.
  const sources = new Map<string, Blob>();
  let sourceBytes = 0;
  async function fileBytes(href: string, signal: AbortSignal) {
    let source = sources.get(href);
    if (!source) {
      const response = await fetch(href, { signal });
      if (!response.ok || Number(response.headers.get("content-length")) > workspaceLimit)
        throw new Error("File unavailable");
      source = await response.blob();
      signal.throwIfAborted();
      if (source.size > workspaceLimit) throw new Error("File exceeds preview limits");
      while (sources.size >= 24 || sourceBytes + source.size > 2 * workspaceLimit) {
        const oldest = sources.keys().next().value!;
        sourceBytes -= sources.get(oldest)!.size;
        sources.delete(oldest);
      }
      sourceBytes += source.size;
      sources.set(href, source);
    }
    return source.arrayBuffer();
  }
  const waiting: (() => Promise<void>)[] = [];
  let worker: Worker | undefined;
  let active = false;
  let lifetime = new AbortController();

  async function pump() {
    if (active) return;
    const work = waiting.shift();
    if (!work) return;
    active = true;
    try {
      await work();
    } finally {
      active = false;
      void pump();
    }
  }

  function parse(bytes: ArrayBuffer, ext: string, expanded: boolean, signal: AbortSignal) {
    return new Promise<TextFilePreview>((resolve, reject) => {
      signal.throwIfAborted();
      const current = (worker ??= new Worker(new URL("./file-preview.worker.ts", import.meta.url), {
        type: "module",
      }));
      function cleanup() {
        current.onmessage = current.onerror = current.onmessageerror = null;
        signal.removeEventListener("abort", abort);
      }
      function abort() {
        cleanup();
        current.terminate();
        worker = undefined;
        reject(signal.reason ?? new Error("Preview unavailable"));
      }
      current.onmessage = (event: MessageEvent<PreviewResponse>) => {
        cleanup();
        if ("preview" in event.data) resolve(event.data.preview);
        else reject(new Error("Preview unavailable"));
      };
      current.onerror = current.onmessageerror = abort;
      signal.addEventListener("abort", abort, { once: true });
      const request: PreviewRequest = { bytes, ext, expanded };
      try {
        current.postMessage(request, [bytes]);
      } catch {
        abort();
      }
    });
  }

  const preview: Preview = (href, ext, expanded, signal) =>
    new Promise((resolve, reject) => {
      const key = JSON.stringify([href, ext, expanded]);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const cached = results.get(key);
      if (cached) {
        resolve(cached);
        return;
      }
      if (!expanded && waiting.length >= 32) {
        reject(new Error("Too many previews"));
        return;
      }
      const controller = new AbortController();
      const scope = lifetime.signal;
      const cancel = controller.signal;
      const cancelPreview = () => controller.abort(signal.reason ?? scope.reason);
      function disconnect() {
        signal.removeEventListener("abort", cancelPreview);
        scope.removeEventListener("abort", cancelPreview);
      }
      function remove() {
        const index = waiting.indexOf(work);
        if (index >= 0) waiting.splice(index, 1);
        disconnect();
        reject(cancel.reason);
      }
      async function work() {
        cancel.removeEventListener("abort", remove);
        const timer = window.setTimeout(() => controller.abort(new Error("Preview timed out")), 15_000);
        try {
          cancel.throwIfAborted();
          let value = results.get(key);
          if (!value) {
            const bytes = await fileBytes(href, cancel);
            value = await parse(bytes, ext, expanded, cancel);
            cancel.throwIfAborted();
            if (results.size >= 24) results.delete(results.keys().next().value!);
            results.set(key, value);
          }
          resolve(value);
        } catch (error) {
          reject(error);
        } finally {
          window.clearTimeout(timer);
          disconnect();
        }
      }
      signal.addEventListener("abort", cancelPreview, { once: true });
      scope.addEventListener("abort", cancelPreview, { once: true });
      cancel.addEventListener("abort", remove, { once: true });
      if (expanded) waiting.unshift(work);
      else waiting.push(work);
      void pump();
    });

  function cached(href: string, ext: string, expanded: boolean) {
    return results.get(JSON.stringify([href, ext, expanded]));
  }
  return {
    preview,
    cached,
    clear() {
      lifetime.abort();
      lifetime = new AbortController();
      worker?.terminate();
      worker = undefined;
      results.clear();
      sources.clear();
      sourceBytes = 0;
    },
  };
}

export function FilePreviewScope({ children }: { children: ReactNode }) {
  const [queue] = useState(createPreviewQueue);
  useEffect(() => () => queue.clear(), [queue]);
  return <FilePreviews.Provider value={queue}>{children}</FilePreviews.Provider>;
}
