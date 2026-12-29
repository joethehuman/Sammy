import PDFDocument from "pdfkit";
import { PDFiumLibrary, type PDFiumPage } from "@hyzyla/pdfium";
import sharp from "sharp";
import { workspaceLimit } from "./workspace-files";

type ProjectPdfPage = { image: Buffer; width: number; height: number; text: string; textTruncated: boolean };
export type ProjectPdfReading = { pages: string[]; truncated: boolean };
const pageTextLimit = 12_000;
const reviewTextLimit = 32_000;

async function rasterPage(page: PDFiumPage, edge: number, quality: number) {
  const { originalWidth, originalHeight } = page.getOriginalSize();
  const longest = Math.max(originalHeight, originalWidth);
  if (!Number.isFinite(longest) || Math.min(originalHeight, originalWidth) <= 0)
    throw new Error("Invalid PDF page");
  const pixels = await page.render({ scale: edge / longest, colorSpace: "RGBA" });
  return sharp(Buffer.from(pixels.data), { raw: { width: pixels.width, height: pixels.height, channels: 4 } })
    .flatten({ background: "white" })
    .jpeg({ quality })
    .toBuffer();
}

export async function renderPdfThumbnail(bytes: Buffer, edge = 720) {
  if (!bytes.length || bytes.length > workspaceLimit)
    throw new Error("PDF thumbnail input exceeds the file limit");
  const library = await PDFiumLibrary.init();
  try {
    const document = await library.loadDocument(bytes);
    try {
      const page = document.getPage(0);
      try {
        return await rasterPage(page, edge, 80);
      } finally {
        page.close();
      }
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
}

// Publish the rendered pages. Interactive actions, scripts and embedded files
// in an untrusted project PDF never enter the downloadable document.
export async function renderProjectPdf(bytes: Buffer) {
  const library = await PDFiumLibrary.init();
  try {
    const document = await library.loadDocument(bytes);
    try {
      if (!document.getPageCount() || document.getPageCount() > 8)
        throw new Error("Use one to eight PDF pages");
      const pages: ProjectPdfPage[] = [];
      let size = 0;
      for (const page of document.pages()) {
        try {
          const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
          if (
            !Number.isFinite(width) ||
            !Number.isFinite(height) ||
            Math.min(width, height) < 1 ||
            Math.max(width, height) > 14_400
          )
            throw new Error("Invalid PDF page size");
          const image = await rasterPage(page, 1600, 90);
          size += image.length;
          if (size > workspaceLimit) throw new Error("PDF pages exceed the download limit");
          let sourceText = "";
          try {
            sourceText = page
              .getText()
              .replace(/\r\n?/g, "\n")
              .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
          } catch {
            /* Image-only pages can still be reviewed from the rendered page. */
          }
          pages.push({
            image,
            width,
            height,
            text: boundedText(sourceText, pageTextLimit),
            textTruncated: sourceText.length > pageTextLimit,
          });
        } finally {
          page.close();
        }
      }
      return pages;
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
}

function boundedText(text: string, limit: number) {
  return text
    .slice(0, limit)
    .replace(/[\ud800-\udfff]/gu, "")
    .trim();
}

export function projectPdfReading(pages: ProjectPdfPage[]): ProjectPdfReading {
  let remaining = reviewTextLimit - (pages.length - 1) * 2;
  let truncated = false;
  const text = pages.map((page) => {
    truncated ||= page.textTruncated || page.text.length > remaining;
    const excerpt = boundedText(page.text, remaining);
    remaining -= excerpt.length;
    return excerpt;
  });
  return { pages: text, truncated };
}

export async function renderProjectPdfDownload(pages: ProjectPdfPage[]) {
  const doc = new PDFDocument({ margin: 0, autoFirstPage: false });
  const chunks: Buffer[] = [];
  doc.on("data", (piece) => chunks.push(piece));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);
  });
  for (const { image, width, height } of pages) {
    doc.addPage({ size: [width, height], margin: 0 });
    doc.image(image, 0, 0, { fit: [width, height], align: "center", valign: "center" });
  }
  doc.end();
  return done;
}
