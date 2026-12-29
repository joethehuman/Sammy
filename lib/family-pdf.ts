import { join } from "node:path";
import sharp from "sharp";
import PDFDocument from "pdfkit";

const fontFile = (weight: number) =>
  join(process.cwd(), "node_modules/@fontsource/nunito/files", `nunito-latin-${weight}-normal.woff`);

export async function renderFamilyPdf(title: string, body: string, illustration?: Buffer) {
  // The title already has its own heading. Avoid printing an identical
  // first line twice when a model also includes it in the flowing text.
  const firstLine = body.split("\n", 1)[0];
  if (firstLine.trim() === title.trim()) body = body.slice(firstLine.length).trimStart();
  const margin = 48;
  const picture = illustration ? await sharp(illustration).metadata() : undefined;
  const doc = new PDFDocument({ size: "LETTER", margin, info: { Title: title, Author: "Sammy" } });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  doc.font(fontFile(700)).fontSize(23).fillColor("#173348").text(title);
  doc.moveDown(0.55);
  if (illustration && picture) {
    const top = doc.y;
    const height = Math.min(body.trim() ? 285 : 620, doc.page.height - margin - top);
    const width = doc.page.width - 2 * margin;
    const scale = Math.min(width / picture.width, height / picture.height);
    const drawn = picture.width * scale;
    doc.image(illustration, (doc.page.width - drawn) / 2, top, { width: drawn });
    doc.y = top + picture.height * scale + 16;
  }
  doc.font(fontFile(400)).fontSize(13).fillColor("#202b33").text(body, margin, doc.y, { lineGap: 3 });
  doc.end();
  return result;
}
