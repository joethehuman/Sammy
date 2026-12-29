"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import type { FileContentPreview } from "../lib/file-preview-content";
import { NoteMarkdown } from "./note-markdown";
import { FilePreviews } from "./file-preview-scope";

export function FilePreview({
  filename,
  href,
  thumbnail,
  expanded = false,
}: {
  filename: string;
  href: string;
  thumbnail?: string;
  expanded?: boolean;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const previews = useContext(FilePreviews);
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const source = JSON.stringify([href, ext, expanded, thumbnail]);
  const [loaded, setLoaded] = useState<{ source: string; scope: typeof previews; value: FileContentPreview }>();
  const completed =
    loaded?.source === source && loaded.scope === previews
      ? loaded.value
      : previews?.cached(href, ext, expanded);
  const preview = completed ?? (expanded && !thumbnail ? previews?.cached(href, ext, false) : undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (preview && "pixels" in preview) canvas.current?.getContext("2d")?.putImageData(preview.pixels, 0, 0);
  }, [preview]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Saved reconnects effects when the retained grid becomes visible again.
    setFailed(false);
    if (completed) return;
    const element = frame.current;
    if ((!expanded && !element) || thumbnail) return;
    const controller = new AbortController();
    async function load() {
      try {
        if (!["pdf", "xlsx", "docx", "txt", "md", "json", "csv", "tsv"].includes(ext))
          throw new Error("Unknown format");
        let result: FileContentPreview;
        if (ext === "pdf") {
          const [response, { readPdfPreview }] = await Promise.all([
            fetch(href, { signal: controller.signal }),
            import("../lib/file-preview-content"),
          ]);
          if (!response.ok) throw new Error("File unavailable");
          const bytes = new Uint8Array(await response.arrayBuffer());
          controller.signal.throwIfAborted();
          result = await readPdfPreview(bytes);
        } else {
          if (!previews) throw new Error("Preview unavailable");
          result = await previews.preview(href, ext, expanded, controller.signal);
        }
        if (!controller.signal.aborted) setLoaded({ source, scope: previews, value: result });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    if (expanded) {
      void load();
      return () => controller.abort();
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void load();
        }
      },
      { rootMargin: "160px" },
    );
    if (element) observer.observe(element);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [href, ext, thumbnail, expanded, previews, source, completed]);

  if (!failed && expanded && ext === "md" && preview && "text" in preview) {
    return (
      <article className="markdown-file">
        <NoteMarkdown text={preview.text} />
        {preview.truncated && <p className="muted">Download the file to read the rest.</p>}
      </article>
    );
  }
  return (
    <span
      ref={frame}
      className={expanded ? "file-preview file-preview-expanded" : "file-preview saved-preview"}
      role="group"
      aria-label={`Preview of ${filename}`}
    >
      {failed ? (
        <span className="file-preview-status" role="status">
          <FileText />
          Preview unavailable
        </span>
      ) : thumbnail ? (
        <img
          loading="lazy"
          src={thumbnail}
          alt={ext === "pdf" ? `First page of ${filename}` : ""}
          onError={() => setFailed(true)}
        />
      ) : preview && "pixels" in preview ? (
        <canvas
          width={preview.pixels.width}
          height={preview.pixels.height}
          ref={canvas}
          role="img"
          aria-label={`First page of ${filename}`}
        />
      ) : preview && "rows" in preview ? (
        <span className="file-sheet">
          {preview.rows.map((row, i) => (
            <span key={i}>
              {row.map((cell, j) => (
                <span key={j}>{cell}</span>
              ))}
            </span>
          ))}
        </span>
      ) : preview && "text" in preview ? (
        <span className="file-paper">{preview.text}</span>
      ) : expanded ? (
        <span className="sr-only" role="status">
          Loading preview…
        </span>
      ) : (
        <span className="file-preview-status">
          <FileText />
          {ext.toUpperCase()}
        </span>
      )}
    </span>
  );
}
