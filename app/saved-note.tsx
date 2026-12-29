"use client";

import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { fetchNote, type Note } from "../lib/saved-note-request";
import { NoteMarkdown } from "./note-markdown";

export function SavedNote({
  href,
  initial,
  prepared,
  excerpt,
}: {
  href: string;
  initial?: Note;
  excerpt?: Note;
  prepared?: Promise<Note | null>;
}) {
  const [note, setNote] = useState<Note | null | undefined>(initial);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (initial) return;
    const controller = new AbortController();
    const request =
      prepared && !retry
        ? prepared.then((note) => note ?? fetchNote(href, controller.signal))
        : fetchNote(href, controller.signal);
    void request.then(
      (result) => {
        if (!controller.signal.aborted) setNote(result);
      },
      () => {
        if (!controller.signal.aborted) setNote(null);
      },
    );
    return () => controller.abort();
  }, [href, retry, prepared, initial]);
  const content = note === undefined ? excerpt : note;
  return (
    <div className="saved-note-body" tabIndex={content ? 0 : undefined} role="region" aria-label="Note content">
      {note === undefined && (
        <p className="sr-only" role="status">
          Loading note…
        </p>
      )}
      {note === null ? (
        <>
          <p role="status">Couldn’t load this note.</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setNote(undefined);
              setRetry((value) => value + 1);
            }}
          >
            Try again
          </Button>
        </>
      ) : (
        content && (
          <>
            {content.description && <NoteMarkdown text={content.description} />}
            {content.body && <NoteMarkdown text={content.body} />}
          </>
        )
      )}
    </div>
  );
}
