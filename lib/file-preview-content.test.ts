import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { readTextFilePreview } from "./text-file-preview";

test("expanded spreadsheet previews show more rows and columns than thumbnails", async () => {
  const data = Array.from({ length: 45 }, (_, row) =>
    Array.from({ length: 15 }, (_, column) => `${row + 1}:${column + 1}`).join(","),
  ).join("\n");
  const bytes = new TextEncoder().encode(data);
  const thumbnail = readTextFilePreview(bytes, "csv");
  const expanded = readTextFilePreview(bytes, "csv", true);

  assert.ok("rows" in thumbnail && "rows" in expanded);
  assert.equal(thumbnail.rows.length, 6);
  assert.equal(thumbnail.rows.at(-1)?.at(-1), "6:4");
  assert.equal(expanded.rows.length, 40);
  assert.equal(expanded.rows.at(-1)?.at(-1), "40:12");
});

test("Office previews parse the first visible worksheet and resolve relationship namespaces", () => {
  const workbook = zipSync({
    "xl/workbook.xml":
      strToU8(`<workbook xmlns:rels="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
      <sheet state="hidden" rels:id="first"/><sheet name="Fixture" rels:id="second"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships><Relationship Id="second" Target="worksheets/visible.xml"/></Relationships>`,
    ),
    "xl/worksheets/visible.xml": strToU8(`<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c>
      <c r="C1" t="inlineStr"><is><t>Mango</t></is></c><c r="D1"><v>42</v></c></row></sheetData></worksheet>`),
    "xl/sharedStrings.xml": strToU8(`<sst><si><r><t>Tea &amp; </t></r><r><t>Cocoa</t></r></si></sst>`),
  });
  assert.deepEqual(readTextFilePreview(workbook, "xlsx"), { rows: [["Tea & Cocoa", "", "Mango", "42"]] });
});

test("spreadsheet previews use the nearest declaration for a worksheet relationship", () => {
  const rels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  function workbook(outer: string, inner: string) {
    return zipSync({
      "xl/workbook.xml": strToU8(`<workbook ${outer}><sheets ${inner}><sheet r:id="one"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="one" Target="worksheets/one.xml"/></Relationships>',
      ),
      "xl/worksheets/one.xml": strToU8(
        '<worksheet><sheetData><row><c r="A1"><v>17</v></c></row></sheetData></worksheet>',
      ),
    });
  }
  const valid = `xmlns:r="${rels}"`;
  const other = 'xmlns:r="urn:other"';
  assert.deepEqual(readTextFilePreview(workbook(other, valid), "xlsx"), { rows: [["17"]] });
  assert.throws(() => readTextFilePreview(workbook(valid, other), "xlsx"), /No worksheet/);
  assert.throws(() => readTextFilePreview(workbook("", ""), "xlsx"), /No worksheet/);
});

test("Word previews preserve spaces between styled runs and separate paragraphs", () => {
  const document = zipSync({
    "word/document.xml": strToU8(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:r><w:t xml:space="preserve">Moon &amp; </w:t></w:r>
          <w:r><w:rPr><w:b/></w:rPr><w:t>stars</w:t></w:r></w:p>
        <w:p><w:r><w:t>Night sky</w:t></w:r></w:p>
      </w:body></w:document>`,
    ),
  });
  for (const expanded of [false, true]) {
    assert.deepEqual(readTextFilePreview(document, "docx", expanded), { text: "Moon & stars\nNight sky" });
  }
});

test("Word preview returns text and rejects invalid XML or external declarations", () => {
  const document = (xml: string) => zipSync({ "word/document.xml": strToU8(xml) });
  const good = document(
    `<?xml version="1.0"?><w:document xmlns:w="fixture"><w:body><w:p><w:r><w:t>Pure text</w:t></w:r></w:p></w:body></w:document>`,
  );
  assert.deepEqual(readTextFilePreview(good, "docx"), { text: "Pure text" });
  for (const invalid of [
    "<!DOCTYPE document><document/>",
    "<document><p></document>",
    "<document/></extra>",
    "<document x=y/>",
  ]) {
    assert.throws(() => readTextFilePreview(document(invalid), "docx"), /Invalid document XML/);
  }
});
