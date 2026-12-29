import assert from "node:assert/strict";
import test from "node:test";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { renderPdfThumbnail, renderProjectPdf } from "./project-pdf";

test("the project PDF thumbnail is a bounded image of the first page", async () => {
  const pdf = new PDFDocument({ size: "LETTER", layout: "landscape" });
  const bytes = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });
  pdf.text("Project summary");
  pdf.addPage({ size: "LETTER", layout: "portrait" }).text("Supporting details");
  pdf.end();

  const original = await bytes;
  const thumbnail = await renderPdfThumbnail(original);
  const { format, width, height } = await sharp(thumbnail).metadata();
  assert.deepEqual({ format, width, height }, { format: "jpeg", width: 720, height: 556 });
  const pages = await renderProjectPdf(original);
  assert.deepEqual(
    pages.map((page) => page.text),
    ["Project summary", "Supporting details"],
  );
  assert.ok(pages.every((page) => page.image.length > 0));
  await assert.rejects(() => renderPdfThumbnail(Buffer.from("Invalid PDF")));
});
