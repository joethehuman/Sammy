import type { PDFiumWorkerDocument } from "@hyzyla/pdfium/worker";
import type { TextFilePreview } from "./text-file-preview";

// Runs in the browser on a profile-authorized download. Only extracted text is displayed.
export type FileContentPreview = TextFilePreview | { pixels: ImageData };

export async function startPdfWorker() {
  const { PDFiumWorkerClient } = await import("@hyzyla/pdfium/worker");
  const asset = new URL("@hyzyla/pdfium/pdfium.wasm", import.meta.url);
  // Turbopack emits a root-relative asset URL. The blob worker needs an absolute URL.
  return PDFiumWorkerClient.spawn({ wasmUrl: new URL(asset.href, window.location.href).href });
}

let pdfWorker: ReturnType<typeof startPdfWorker> | undefined;
let renderingPages = 0;

export async function renderPdfPage(doc: PDFiumWorkerDocument, index: number, edge: number) {
  const page = await doc.getPage(index);
  try {
    const { originalWidth, originalHeight } = await page.getOriginalSize();
    const longest = Math.max(originalWidth, originalHeight);
    if (!Number.isFinite(longest) || Math.min(originalWidth, originalHeight) <= 0) {
      throw new Error("Invalid page dimensions");
    }
    const bitmap = await page.render({ scale: edge / longest });
    return new ImageData(new Uint8ClampedArray(bitmap.data), bitmap.width, bitmap.height);
  } finally {
    await page.close();
  }
}

export async function readPdfPreview(bytes: Uint8Array) {
  const worker = (pdfWorker ??= startPdfWorker());
  renderingPages++;
  try {
    const doc = await (await worker).loadDocument(bytes);
    try {
      return { pixels: await renderPdfPage(doc, 0, 720) };
    } finally {
      await doc.destroy();
    }
  } finally {
    if (--renderingPages === 0) {
      pdfWorker = undefined;
      await (await worker).destroy();
    }
  }
}
