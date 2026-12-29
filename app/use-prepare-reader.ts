"use client";

import { useRef } from "react";
import type { Artifact } from "./artifact-preview";
import { fetchNote, type Note } from "../lib/saved-note-request";

export function usePrepareReader(artifact: Artifact | null, revision?: object) {
  const prepared = useRef<{ href: string; revision?: object; expires: number; request: Promise<Note | null> }>(
    undefined,
  );
  return function prepare() {
    if (artifact?.kind === "pdf") void import("./pdf-reader").catch(() => {});
    if (artifact?.kind !== "note") return;
    if (artifact.initialNote) return;
    const current = prepared.current;
    if (current?.href === artifact.href && current.revision === revision && current.expires > Date.now())
      return current.request;
    const request = fetchNote(artifact.href, AbortSignal.timeout(5000)).catch(() => null);
    prepared.current = { href: artifact.href, revision, expires: Date.now() + 5000, request };
    return request;
  };
}
