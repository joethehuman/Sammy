import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import { editPdf, pdfFields, recoverPrintableIllustration } from "./pdf-edit";
import { renderProjectPdf } from "./project-pdf";
import { photoSize, transformPhoto } from "./photo-edit";
import { renderFamilyPdf } from "./family-pdf";
import { parsePrimaryAction } from "./primary-action";

test("precise photo edits preserve original pixels outside the requested transform", async () => {
  const input = await sharp({ create: { width: 128, height: 80, channels: 3, background: "#f2debe" } })
    .composite([
      { input: { create: { width: 25, height: 25, channels: 3, background: "#295099" } }, left: 0, top: 0 },
    ])
    .png()
    .toBuffer();
  const crop = await transformPhoto(input, { type: "crop", left: 0, top: 0, width: 24, height: 24 });
  assert.deepEqual(await photoSize(crop), { width: 24, height: 24 });
  assert.deepEqual([...(await sharp(crop).raw().toBuffer()).subarray(0, 3)], [41, 80, 153]);
  const labeled = await transformPhoto(input, {
    type: "label",
    text: "A < B",
    left: 60,
    top: 26,
    color: "black",
    size: 16,
  });
  assert.deepEqual(
    (await sharp(labeled).raw().toBuffer()).subarray(0, 3),
    (await sharp(input).raw().toBuffer()).subarray(0, 3),
  );
  assert.deepEqual(await photoSize(await transformPhoto(input, { type: "resize", width: 64, height: 40 })), {
    width: 64,
    height: 40,
  });
  assert.deepEqual(await photoSize(await transformPhoto(input, { type: "rotate", degrees: 90 })), {
    width: 80,
    height: 128,
  });
  await assert.rejects(
    () => transformPhoto(input, { type: "crop", left: 127, top: 0, width: 20, height: 20 }),
    /outside/,
  );
});

test("page edits preserve extractable text while stripping PDF actions", async () => {
  const original = await PDFDocument.create();
  const font = await original.embedFont(StandardFonts.Helvetica);
  for (const content of ["First page", "Second page"])
    original.addPage().drawText(content, { font, x: 50, y: 700 });
  original.addJavaScript("fixture", "app.alert('fixture')");
  original.catalog.set(PDFName.of("OpenAction"), original.context.obj({ S: "JavaScript", JS: "fixture" }));
  const input = Buffer.from(await original.save());
  const revised = await editPdf(input, { type: "pages", pages: [2, 1] }, "Reordered");
  const pages = await renderProjectPdf(revised.bytes);
  assert.deepEqual(
    pages.map((page) => page.text.trim()),
    ["Second page", "First page"],
  );
  const sanitized = await PDFDocument.load(revised.bytes);
  assert.equal(sanitized.catalog.has(PDFName.of("OpenAction")), false);
  assert.equal(sanitized.catalog.has(PDFName.of("Names")), false);
  await assert.rejects(() => editPdf(input, { type: "pages", pages: [3] }, "Bad page"), /isn’t in/);
});

test("saved printables retain unaffected text and interactive PDFs retain typed fields", async () => {
  const plain = { body: "Date: May 3\nPlease keep the address." };
  const source = await renderFamilyPdf("Invitation", plain.body);
  const revised = await editPdf(
    source,
    { type: "replace", find: "May 3", replacement: "May 4" },
    "Invitation",
    plain,
  );
  assert.match((await renderProjectPdf(revised.bytes))[0].text, /May 4[\s\S]*Please keep the address/);
  await assert.rejects(
    () => editPdf(source, { type: "replace", find: "May 3", replacement: "May 4" }, "Invitation"),
    /editable source/,
  );

  const document = await PDFDocument.create();
  const page = document.addPage();
  const form = document.getForm();
  form.createTextField("name").addToPage(page, { x: 20, y: 60 });
  form.createCheckBox("accept").addToPage(page, { x: 20, y: 20 });
  const filled = await editPdf(
    Buffer.from(await document.save()),
    { type: "fill", fields: { name: "Jamie", accept: true } },
    "Form",
  );
  assert.deepEqual(await pdfFields(filled.bytes), [
    { name: "name", type: "text", value: "Jamie" },
    { name: "accept", type: "checkbox", value: true },
  ]);
});

test("older illustrated printables can recover the actual artwork for text changes", async () => {
  const picture = await sharp({ create: { width: 30, height: 42, channels: 3, background: "#a83103" } })
    .png()
    .toBuffer();
  const pdf = await renderFamilyPdf("Old invitation", "Friday at noon", picture);
  const recovered = await recoverPrintableIllustration(pdf);
  assert.ok(recovered);
  assert.deepEqual(await photoSize(recovered), { width: 30, height: 42 });
  assert.deepEqual(
    await sharp(recovered).removeAlpha().raw().toBuffer(),
    await sharp(picture).raw().toBuffer(),
  );
});

test("local OCR adds actual searchable text to an image-only scan", async () => {
  const svg = Buffer.from(
    '<svg width="800" height="400"><rect width="800" height="400" fill="white"/><text x="70" y="175" font-size="64" font-family="sans-serif" fill="black">SHARK PICNIC</text><text x="70" y="255" font-size="48" font-family="sans-serif" fill="black">Saturday at noon</text></svg>',
  );
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 200]);
  page.drawImage(await doc.embedPng(await sharp(svg).png().toBuffer()), {
    x: 0,
    y: 0,
    width: 400,
    height: 200,
  });
  const source = Buffer.from(await doc.save());
  assert.equal((await renderProjectPdf(source))[0].text.trim(), "");
  const { bytes } = await editPdf(source, { type: "ocr" }, "Searchable scan");
  const [scanned] = await renderProjectPdf(bytes);
  assert.match(scanned.text, /SHARK\s+PICNIC/i);
  assert.match(scanned.text, /Saturday\s+at\s+noon/i);
  assert.deepEqual(scanned.image, (await renderProjectPdf(source))[0].image);
});

test("Sammy actions accept a scoped asset reference and reject broad or malformed edits", () => {
  const assetRef = "file:00112233-4455-6677-8899-aabbccddeeff";
  for (const kind of ["edit_photo", "edit_pdf", "asset_inspect", "asset_versions"]) {
    const operation =
      kind === "edit_photo"
        ? { type: "generate", prompt: "Change the blue hat to green." }
        : kind === "edit_pdf"
          ? { type: "pages", pages: [2, 1] }
          : undefined;
    assert.ok("decision" in parsePrimaryAction(JSON.stringify({ kind, assetRef, operation }), [kind]));
    assert.ok(
      "problem" in
        parsePrimaryAction(JSON.stringify({ kind, assetRef: "https://example.test/foo", operation }), [kind]),
    );
  }
  assert.ok(
    "problem" in
      parsePrimaryAction(
        JSON.stringify({ kind: "edit_pdf", assetRef, operation: { type: "pages", pages: [0] } }),
      ),
  );
});
