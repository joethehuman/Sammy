import { parse } from "csv-parse/browser/esm/sync";
import { strFromU8, unzipSync } from "fflate";
import { DomHandler, DomUtils, Parser } from "htmlparser2";
import { workspaceLimit } from "./workspace-files";

export type TextFilePreview = { text: string; truncated?: boolean } | { rows: string[][] };
type XmlElement = ReturnType<typeof DomUtils.findAll>[number];
const relationshipNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function readXml(xml: string) {
  const dom = new DomHandler();
  const path: string[] = [];
  const attributes = new Set<string>();
  let roots = 0;
  const invalid = () => {
    throw new Error("Invalid document XML");
  };
  class OfficeXmlParser extends Parser {
    override onclosetag(start: number, end: number) {
      if (path.at(-1) !== xml.slice(start, end)) invalid();
      super.onclosetag(start, end);
    }
  }
  const parser = new OfficeXmlParser(
    {
      onopentagname: () => attributes.clear(),
      onattribute(name, _value, quote) {
        if (!quote || attributes.has(name)) invalid();
        attributes.add(name);
      },
      onopentag(name, values) {
        if ((!path.length && ++roots > 1) || path.length >= 128 || localName(name) === "parsererror") invalid();
        path.push(name);
        dom.onopentag(name, values);
      },
      onclosetag(name, implicit) {
        if ((implicit && xml.slice(parser.endIndex - 1, parser.endIndex + 1) !== "/>") || path.pop() !== name)
          invalid();
        dom.onclosetag();
      },
      ontext(text) {
        if (!path.length && text.trim()) invalid();
        dom.ontext(text);
      },
      onprocessinginstruction(name) {
        // OOXML parts need neither DTDs nor any external resources.
        if (name.startsWith("!")) invalid();
      },
    },
    { xmlMode: true },
  );
  parser.end(xml);
  if (roots !== 1 || path.length) invalid();
  return dom.root;
}

function localName(name: string) {
  return name.slice(name.lastIndexOf(":") + 1);
}
function elements(node: { children: XmlElement["children"] }, tag: string) {
  return DomUtils.findAll((element) => localName(element.name) === tag, node.children);
}
function sheetRelationshipId(sheet: XmlElement) {
  for (const [name, id] of Object.entries(sheet.attribs)) {
    if (!name.endsWith(":id")) continue;
    const attribute = "xmlns:" + name.slice(0, -3);
    // The nearest declaration wins. A document node has no attributes.
    for (let node: XmlElement["parent"] = sheet; node && "attribs" in node; node = node.parent) {
      if (!Object.hasOwn(node.attribs, attribute)) continue;
      if (node.attribs[attribute] === relationshipNamespace) return id;
      break;
    }
  }
}

function officePreview(bytes: Uint8Array, word: boolean, expanded: boolean): TextFilePreview {
  function read(path: string, optional = false) {
    const part = unzipSync(bytes, {
      filter: (entry) => entry.name === path && entry.originalSize <= 4 * 1024 * 1024,
    })[path];
    if (part) return readXml(strFromU8(part));
    if (optional) return null;
    throw new Error("Document part unavailable");
  }
  if (word) {
    const paragraphs = elements(read("word/document.xml")!, "p");
    const text = paragraphs
      .slice(0, expanded ? 100 : 20)
      .map((p) => elements(p, "t").map(DomUtils.textContent).join(""))
      .join("\n");
    return { text: text.trim().slice(0, expanded ? 24_000 : 1200) };
  }
  const workbook = read("xl/workbook.xml")!;
  const sheet = elements(workbook, "sheet").find(
    (s) => !["hidden", "veryHidden"].includes(s.attribs.state || ""),
  );
  const id = sheet && sheetRelationshipId(sheet);
  const rel =
    id && elements(read("xl/_rels/workbook.xml.rels")!, "Relationship").find((r) => r.attribs.Id === id);
  if (!rel || !rel.attribs.Target || rel.attribs.TargetMode === "External") throw new Error("No worksheet");
  const target = new URL(rel.attribs.Target, "https://workbook.invalid/xl/workbook.xml");
  if (target.origin !== "https://workbook.invalid" || !target.pathname.startsWith("/xl/worksheets/"))
    throw new Error("No worksheet");
  const rows = elements(read(target.pathname.slice(1))!, "row");
  const strings = read("xl/sharedStrings.xml", true);
  const shared = strings && elements(strings, "si");
  return {
    rows: rows.slice(0, expanded ? 40 : 6).map((row) => {
      const values: string[] = [];
      for (const cell of elements(row, "c")) {
        const ref = (expanded ? /^([A-L])\d+$/ : /^([A-D])\d+$/).exec(cell.attribs.r || "");
        if (!ref) continue;
        const type = cell.attribs.t;
        const valueNode = elements(cell, "v")[0];
        const value = valueNode ? DomUtils.textContent(valueNode) : "";
        const labelNode =
          type === "s" ? shared?.[Number(value)] : type === "inlineStr" ? elements(cell, "is")[0] : undefined;
        const label = labelNode
          ? DomUtils.textContent(labelNode)
          : type === "s" || type === "inlineStr"
            ? ""
            : value;
        values[ref[1].charCodeAt(0) - 65] = label.slice(0, 100);
      }
      return Array.from(values, (value) => value || "");
    }),
  };
}

export function readTextFilePreview(bytes: Uint8Array, ext: string, expanded = false): TextFilePreview {
  if (!bytes.length || bytes.length > workspaceLimit) throw new Error("File exceeds preview limits");
  if (ext === "xlsx" || ext === "docx") return officePreview(bytes, ext === "docx", expanded);
  const table = ext === "csv" || ext === "tsv";
  const text = new TextDecoder().decode(table && expanded ? bytes : bytes.subarray(0, 64 * 1024));
  if (table) {
    const rows: string[][] = parse(text, {
      delimiter: ext === "csv" ? "," : "\t",
      bom: true,
      to: expanded ? 40 : 6,
      relax_column_count: true,
    });
    return { rows: rows.map((row) => row.slice(0, expanded ? 12 : 4).map((cell) => cell.slice(0, 100))) };
  }
  if (expanded && ext === "md") return { text, truncated: bytes.length > 64 * 1024 };
  return { text: text.trim().slice(0, expanded ? 24_000 : 1200) };
}
