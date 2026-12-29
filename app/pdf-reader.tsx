"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFiumWorkerDocument } from "@hyzyla/pdfium/worker";
import { enablePdfTouchGestures } from "../lib/pdf-touch-gestures";

type PdfTools = typeof import("../lib/file-preview-content");
type OpenPdf = { document: PDFiumWorkerDocument; count: number; render: PdfTools["renderPdfPage"] };

function PdfPage({
  pdf,
  index,
  onFirstPageSettled,
}: {
  pdf: OpenPdf;
  index: number;
  onFirstPageSettled?: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [nearby, setNearby] = useState(false);
  const [ratio, setRatio] = useState(8.5 / 11);
  const [failed, setFailed] = useState(false);
  const shouldRender = index === 0 || nearby;

  useEffect(() => {
    const element = frame.current;
    if (!element || index === 0) return;
    const observer = new IntersectionObserver(([entry]) => setNearby(entry.isIntersecting), {
      root: element.closest(".artifact-scroll"),
      rootMargin: "400px 0px",
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [index, pdf]);

  useEffect(() => {
    const element = canvas.current;
    if (!shouldRender || !element || failed) return;
    let active = true;
    const renderPage = async () => {
      try {
        const pixels = await pdf.render(pdf.document, index, 1600);
        if (!active) return;
        element.width = pixels.width;
        element.height = pixels.height;
        const context = element.getContext("2d");
        if (!context) throw new Error("PDF canvas unavailable");
        context.putImageData(pixels, 0, 0);
        setRatio(pixels.width / pixels.height);
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) onFirstPageSettled?.();
      }
    };
    void renderPage();
    return () => {
      active = false;
    };
  }, [failed, index, onFirstPageSettled, pdf, shouldRender]);

  return (
    <figure className="pdf-page">
      <div ref={frame} className="pdf-page-image" style={{ aspectRatio: ratio }}>
        {failed ? (
          <p role="status">This page couldn’t be displayed.</p>
        ) : (
          shouldRender && <canvas ref={canvas} role="img" aria-label={`PDF page ${index + 1}`} />
        )}
      </div>
      <figcaption className="sr-only">
        Page {index + 1} of {pdf.count}
      </figcaption>
    </figure>
  );
}

// Keep short first and last pages reachable in tall or resized readers.
function pagePosition(viewport: HTMLDivElement, pages: HTMLCollection) {
  const count = pages.length;
  const end = viewport.scrollHeight - viewport.clientHeight;
  if (end <= 1) return `${count} pages`;
  if (viewport.scrollTop <= 0) return `1 of ${count}`;
  if (viewport.scrollTop >= end - 1) return `${count} of ${count}`;
  const middle = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
  let first = 0,
    last = count - 1;
  while (first < last) {
    const index = Math.floor((first + last) / 2);
    if (pages[index].getBoundingClientRect().bottom < middle) first = index + 1;
    else last = index;
  }
  return `${first + 1} of ${count}`;
}

export function PdfReader({
  href,
  title,
  onSettled,
  onPosition,
}: {
  href: string;
  title: string;
  onSettled: (ready: boolean) => void;
  onPosition: (label: string) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<OpenPdf>();
  const [failed, setFailed] = useState(false);
  const [firstPageSettled, setFirstPageSettled] = useState(false);
  const showPages = useCallback(() => {
    setFirstPageSettled(true);
    onSettled(true);
  }, [onSettled]);

  useEffect(() => {
    if (viewport.current) return enablePdfTouchGestures(viewport.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let worker: Awaited<ReturnType<PdfTools["startPdfWorker"]>> | undefined;
    async function load() {
      try {
        const bytesRequest = fetch(href, { signal: controller.signal }).then(async (response) => {
          if (!response.ok) throw new Error("PDF unavailable");
          return new Uint8Array(await response.arrayBuffer());
        });
        const workerRequest = import("../lib/file-preview-content").then(async (tools) => {
          controller.signal.throwIfAborted();
          const client = await tools.startPdfWorker();
          if (controller.signal.aborted) {
            await client.destroy();
            controller.signal.throwIfAborted();
          }
          worker = client;
          return { client, renderPdfPage: tools.renderPdfPage };
        });
        const [bytes, { client, renderPdfPage }] = await Promise.all([bytesRequest, workerRequest]);
        controller.signal.throwIfAborted();
        const document = await client.loadDocument(bytes);
        const count = await document.getPageCount();
        if (!count) throw new Error("Empty PDF");
        if (!controller.signal.aborted) setPdf({ document, count, render: renderPdfPage });
      } catch {
        if (!controller.signal.aborted) {
          controller.abort();
          void worker?.destroy().catch(() => {});
          worker = undefined;
          setFailed(true);
          onSettled(true);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      void worker?.destroy().catch(() => {});
    };
  }, [href, onSettled]);

  useEffect(() => {
    const element = viewport.current;
    const pages = element?.querySelector(".pdf-pages");
    if (!firstPageSettled || !element || !pages || pages.childElementCount < 2) return;
    const update = () => onPosition(pagePosition(element, pages.children));
    const resize = new ResizeObserver(update);
    resize.observe(element);
    resize.observe(pages);
    element.addEventListener("scroll", update);
    return () => {
      resize.disconnect();
      element.removeEventListener("scroll", update);
    };
  }, [firstPageSettled, onPosition]);

  const loading = !failed && !firstPageSettled;
  return (
    <div className="pdf-reader">
      <div
        ref={viewport}
        className="artifact-scroll pdf-viewport"
        tabIndex={0}
        role="region"
        aria-label={`Preview of ${title}`}
      >
        {failed && (
          <p className="artifact-status" role="status">
            This PDF couldn’t be displayed.
          </p>
        )}
        {pdf && (
          <div className="pdf-pages" style={loading ? { display: "none" } : undefined}>
            {Array.from({ length: pdf.count }, (_, index) => (
              <PdfPage
                key={index}
                pdf={pdf}
                index={index}
                onFirstPageSettled={index === 0 ? showPages : undefined}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
