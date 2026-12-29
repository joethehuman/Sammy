import {
  degrees,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFRawStream,
  PDFRef,
  PDFSignature,
  PDFTextField,
  popGraphicsState,
  pushGraphicsState,
  setTextRenderingMode,
  StandardFonts,
  TextRenderingMode,
} from "pdf-lib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import sharp from "sharp";
import { AssetEditError, type PdfOperation } from "./asset-operations";
import { renderFamilyPdf } from "./family-pdf";
import { renderProjectPdf } from "./project-pdf";
import { workspaceLimit } from "./workspace-files";

const activeEntries = [
  "A",
  "AA",
  "OpenAction",
  "Names",
  "JS",
  "JavaScript",
  "EmbeddedFiles",
  "EF",
  "AF",
  "Collection",
  "RichMedia",
  "RichMediaContent",
  "RichMediaSettings",
  "Movie",
  "Sound",
  "3D",
  "Requirements",
  "CO",
];
const name = PDFName.of;

// Read untrusted PDFs with the same page limit used by the project reviewer.
async function loadPdf(bytes: Buffer) {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
  } catch {
    throw new AssetEditError("Open an unlocked, readable PDF to make this revision.");
  }
  if (!doc.getPageCount() || doc.getPageCount() > 8)
    throw new AssetEditError("Choose a PDF with one to eight pages.");
  return doc;
}

// Older direct printables kept the single reviewed illustration inside the
// PDFKit output. Recover those pixels without asking the image model to redraw.
export async function recoverPrintableIllustration(bytes: Buffer) {
  const doc = await loadPdf(bytes);
  const imageStreams = doc.context
    .enumerateIndirectObjects()
    .map(([, obj]) => obj)
    .filter(
      (obj): obj is PDFRawStream =>
        obj instanceof PDFRawStream && obj.dict.get(name("Subtype")) === name("Image"),
    );
  if (imageStreams.length !== 1) return;
  const dimensions = ["Width", "Height"].map((field) => imageStreams[0].dict.lookup(name(field)));
  if (
    !dimensions.every((value) => value instanceof PDFNumber && value.asNumber() > 0 && value.asNumber() <= 1280)
  )
    return;
  const library = await PDFiumLibrary.init();
  try {
    const printable = await library.loadDocument(bytes);
    try {
      const page = printable.getPage(0);
      try {
        const images = [...page.objects()].filter((object) => object.type === "image");
        if (images.length !== 1) return;
        const { width, height, data } = await images[0].render();
        return sharp(Buffer.from(data), { raw: { width, height, channels: 4 } })
          .png()
          .toBuffer();
      } finally {
        page.close();
      }
    } finally {
      printable.destroy();
    }
  } finally {
    library.destroy();
  }
}

export async function pdfFields(bytes: Buffer) {
  const doc = await loadPdf(bytes);
  if (doc.getForm().hasXFA()) return [];
  return doc
    .getForm()
    .getFields()
    .slice(0, 40)
    .map((field) => ({
      name: field.getName().slice(0, 160),
      ...(field instanceof PDFTextField && { type: "text", value: (field.getText() ?? "").slice(0, 250) }),
      ...(field instanceof PDFCheckBox && { type: "checkbox", value: field.isChecked() }),
      ...((field instanceof PDFDropdown ||
        field instanceof PDFOptionList ||
        field instanceof PDFRadioGroup) && {
        type: "choice",
        options: field.getOptions().slice(0, 20),
        value: field.getSelected(),
      }),
    }));
}

function cleanDocument(doc: PDFDocument) {
  const form = doc.getForm();
  if (form.hasXFA()) throw new AssetEditError("This PDF uses an XFA form, which needs a different editor.");
  if (doc.catalog.has(name("Perms")) || form.getFields().some((field) => field instanceof PDFSignature))
    throw new AssetEditError("This signed PDF needs to stay in its original form.");
  // Keep widgets for interactive fields. Other annotation types can contain
  // actions or attached material and do not belong in the reviewed download.
  for (const page of doc.getPages()) {
    const annotations = page.node.Annots();
    if (!annotations) continue;
    for (let i = annotations.size() - 1; i >= 0; i--) {
      const annotation = annotations.lookup(i);
      if (!(annotation instanceof PDFDict) || annotation.get(name("Subtype")) !== name("Widget"))
        annotations.remove(i);
    }
  }

  const processed = new Set<object>();
  function clear(value: unknown, depth: number) {
    if (typeof value !== "object" || value === null || processed.has(value)) return;
    if (depth > 80) throw new AssetEditError("This PDF has a structure that can’t be safely edited.");
    processed.add(value);
    if (value instanceof PDFRawStream) {
      if (value.dict.has(name("F"))) throw new AssetEditError("This PDF relies on external file content.");
      clear(value.dict, depth + 1);
    } else if (value instanceof PDFDict) {
      for (const entry of activeEntries) value.delete(name(entry));
      for (const [, child] of value.entries()) clear(child, depth + 1);
    } else if (value instanceof PDFArray) {
      for (const child of value.asArray()) clear(child, depth + 1);
    }
  }
  for (const [, value] of doc.context.enumerateIndirectObjects()) clear(value, 0);
  // Start from an allowlisted catalog. Page content, fonts, and interactive
  // fields remain in the original coordinate system.
  for (const key of doc.catalog.keys()) {
    if (![name("Type"), name("Pages"), name("AcroForm"), name("Lang")].includes(key)) doc.catalog.delete(key);
  }
}

function pageNumbers(count: number, pages: number[]) {
  if (pages.some((page) => page > count)) throw new AssetEditError("One of those pages isn’t in the PDF.");
  return pages.map((page) => page - 1);
}

function fillFields(doc: PDFDocument, fields: Record<string, string | boolean | string[]>) {
  const form = doc.getForm();
  for (const [fieldName, value] of Object.entries(fields)) {
    const field = form.getFieldMaybe(fieldName);
    if (field instanceof PDFTextField && typeof value === "string") field.setText(value);
    else if (field instanceof PDFCheckBox && typeof value === "boolean") {
      if (value) field.check();
      else field.uncheck();
    } else if (
      field instanceof PDFRadioGroup &&
      typeof value === "string" &&
      field.getOptions().includes(value)
    )
      field.select(value);
    else if (
      (field instanceof PDFDropdown || field instanceof PDFOptionList) &&
      typeof value !== "boolean" &&
      [value].flat().every((option) => field.getOptions().includes(option))
    )
      field.select(value);
    else throw new AssetEditError("A requested field or option doesn’t match this PDF form.");
  }
  try {
    form.updateFieldAppearances();
  } catch {
    throw new AssetEditError("The form couldn’t display one of the requested values with its available font.");
  }
}

export async function editPdf(
  original: Buffer,
  operation: PdfOperation,
  title: string,
  template?: { body: string; illustration?: Buffer },
  signal?: AbortSignal,
) {
  if (operation.type === "replace") {
    if (!template)
      throw new AssetEditError(
        "This PDF needs its editable source to replace text. I can still work with its pages or form fields.",
      );
    const { body, illustration } = template;
    if (body.split(operation.find).length !== 2)
      throw new AssetEditError("I couldn’t identify one exact match for that text.");
    const revised = body.replace(operation.find, () => operation.replacement);
    if (revised.length > 6000)
      throw new AssetEditError("The revised text is too long for this printable template.");
    return { bytes: await renderFamilyPdf(title, revised, illustration), body: revised, illustration };
  }

  const doc = await loadPdf(original);
  cleanDocument(doc);
  let output = doc;
  switch (operation.type) {
    case "pages": {
      const indexes = pageNumbers(doc.getPageCount(), operation.pages);
      if (doc.getForm().getFields().length)
        throw new AssetEditError("Reordering this document would break its interactive fields.");
      output = await PDFDocument.create();
      for (const page of await output.copyPages(doc, indexes)) output.addPage(page);
      break;
    }
    case "rotate":
      for (const i of operation.pages
        ? pageNumbers(doc.getPageCount(), operation.pages)
        : doc.getPageIndices()) {
        const page = doc.getPage(i);
        page.setRotation(degrees((page.getRotation().angle + operation.degrees + 360) % 360));
      }
      break;
    case "fill":
      fillFields(doc, operation.fields);
      break;
    case "ocr":
      await addSearchableText(doc, original, signal);
      break;
  }
  // Keep only objects reachable from the sanitized catalog. Detached scripts,
  // attachments, and old document metadata must not survive in the file bytes.
  delete output.context.trailerInfo.Info;
  delete output.context.trailerInfo.ID;
  output.setTitle(title);
  const kept = new Set<object>();
  function visit(value: unknown) {
    if (value === null || typeof value !== "object" || kept.has(value)) return;
    kept.add(value);
    if (value instanceof PDFRef) visit(output.context.lookup(value));
    else if (value instanceof PDFDict) {
      for (const [, item] of value.entries()) visit(item);
    } else if (value instanceof PDFRawStream) visit(value.dict);
    else if (value instanceof PDFArray) {
      for (const item of value.asArray()) visit(item);
    }
  }
  visit(output.context.trailerInfo.Root);
  visit(output.context.trailerInfo.Info);
  for (const [ref] of output.context.enumerateIndirectObjects()) {
    if (!kept.has(ref)) output.context.delete(ref);
  }
  const bytes = Buffer.from(await output.save({ updateFieldAppearances: false }));
  if (bytes.length > workspaceLimit) throw new AssetEditError("The edited PDF is too large to save.");
  return { bytes };
}

async function addSearchableText(doc: PDFDocument, source: Buffer, signal?: AbortSignal) {
  const { createWorker } = await import("tesseract.js");
  const { createRequire } = await import("node:module");
  const { dirname, join } = await import("node:path");
  const data = dirname(
    createRequire(join(process.cwd(), "package.json")).resolve("@tesseract.js-data/eng/package.json"),
  );
  const pages = await renderProjectPdf(source);
  if (pages.every((page) => page.text.trim()))
    throw new AssetEditError("This PDF already has searchable text on every page.");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  const bounds = signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000);
  bounds.throwIfAborted();
  const launch = createWorker("eng", 1, { langPath: join(data, "4.0.0_best_int"), cacheMethod: "none" });
  let stop: () => void = () => {};
  const halted = new Promise<never>((_, reject) => {
    stop = () => reject(bounds.reason);
    bounds.addEventListener("abort", stop, { once: true });
  });
  let worker: Awaited<typeof launch> | undefined;
  let words = 0;
  try {
    worker = await Promise.race([launch, halted]);
    for (const [index, page] of pages.entries()) {
      bounds.throwIfAborted();
      if (page.text.trim()) continue;
      const target = doc.getPage(index);
      if (target.getRotation().angle !== 0)
        throw new AssetEditError("Make the scanned pages upright before adding searchable text.");
      const { data: result } = await Promise.race([worker.recognize(page.image, {}, { tsv: true }), halted]);
      const image = await sharp(page.image).metadata();
      const box = target.getCropBox();
      const scaleX = box.width / image.width,
        scaleY = box.height / image.height;
      target.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
      for (const line of result.tsv?.split("\n") ?? []) {
        const [level, , , , , , x, y, , height, confidence, word] = line.split("\t");
        if (level !== "5" || !word || +confidence < 40 || words >= 6000) continue;
        const text = [...word].filter((character) => supported.has(character.codePointAt(0)!)).join("");
        if (text && Number.isFinite(+x) && Number.isFinite(+y) && +height > 0) {
          const size = Math.max(4, +height * scaleY);
          target.drawText(text, {
            x: box.x + +x * scaleX,
            y: box.y + box.height - (+y + +height) * scaleY,
            size,
            font,
          });
          words++;
        }
      }
      target.pushOperators(popGraphicsState());
    }
  } finally {
    bounds.removeEventListener("abort", stop);
    if (worker) await worker.terminate();
    else
      void launch
        .then(
          (instance) => instance.terminate(),
          () => {},
        )
        .catch(() => {});
  }
  if (!words)
    throw new AssetEditError("I couldn’t read enough text in this scan to add a reliable search layer.");
}
