import { googleApiCall } from "./google-api";
import { objectValue } from "./google-gateway";
import type { GoogleChange } from "./google-approval-card";

type Preview = {
  changes: GoogleChange[];
  target?: string;
  request: { method: string; url: string; body?: Record<string, unknown> };
};
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function describeRange(value: unknown) {
  const range = objectValue(value);
  if (!range) return;
  return typeof range.startIndex === "number"
    ? `positions ${range.startIndex}–${range.endIndex ?? "end"}`
    : typeof range.index === "number"
      ? `position ${range.index}`
      : range.type === "ALL"
        ? "all text"
        : undefined;
}

export function cellPreview(url: string, values?: unknown[]): GoogleChange {
  const address = new URL(url);
  const range = decodeURIComponent(address.pathname.split("/").pop() ?? "");
  const mode = address.searchParams.get("valueInputOption");
  return {
    title: mode ? "Update cells" : "Read cells",
    detail: [
      range,
      mode === "USER_ENTERED"
        ? "Interpret entered values, including formulas"
        : mode === "RAW"
          ? "Enter values as provided"
          : null,
    ]
      .filter(Boolean)
      .join(" · "),
    rows: values?.map((row) =>
      Array.isArray(row)
        ? row.map((cell) => (cell == null ? "" : typeof cell === "object" ? "Unsupported value" : String(cell)))
        : [],
    ),
  };
}

// A deck can create all its slides before inserting text into their shapes.
// Resolve those references here so only member-facing content reaches chat.
export function describeBatch(requests: unknown[], newDeck = false): GoogleChange[] {
  const slides: GoogleChange[] = [];
  const owners = new Map<string, GoogleChange>();
  const changes: GoogleChange[] = [];
  const formatting = new Set<string>();
  for (const [index, request] of requests.entries()) {
    for (const [operation, value] of Object.entries(objectValue(request) ?? {})) {
      const args = objectValue(value) ?? {};
      const id = text(args.objectId);
      if (operation === "createSlide") {
        const slide: GoogleChange = { title: "Add a slide" };
        const index = typeof args.insertionIndex === "number" ? args.insertionIndex : undefined;
        if (!newDeck && index !== undefined) slide.title = "Add slide " + (index + 1);
        slides.splice(index ?? slides.length, 0, slide);
        if (id) owners.set(id, slide);
        if (Array.isArray(args.placeholderIdMappings)) {
          for (const item of args.placeholderIdMappings) {
            const placeholder = text(objectValue(item)?.objectId);
            if (placeholder) owners.set(placeholder, slide);
          }
        }
        continue;
      }
      const page = text(objectValue(args.elementProperties)?.pageObjectId);
      const slide = owners.get(page ?? id ?? "");
      if (slide && id && page) owners.set(id, slide);
      if (operation === "createShape" && slide && args.shapeType === "TEXT_BOX") continue;
      if (operation === "insertText" && slide) {
        const inserted = text(args.text)?.trim();
        if (inserted) slide.content = slide.content ? slide.content + "\n" + inserted : inserted;
        continue;
      }
      const link = text(objectValue(objectValue(args.style)?.link)?.url);
      const detail = describeRange(args.range ?? args.textRange ?? args.location);
      if (operation === "insertText") {
        const previous = objectValue(objectValue(requests[index - 1])?.deleteText);
        if (
          id &&
          previous?.objectId === id &&
          !previous.cellLocation &&
          !args.cellLocation &&
          objectValue(previous.textRange)?.type === "ALL" &&
          args.insertionIndex === 0 &&
          changes.at(-1)?.title === "Delete text"
        ) {
          changes.pop();
          changes.push({ title: "Replace all text in one box", content: text(args.text) });
          continue;
        }
        changes.push({
          title: "Insert text",
          detail: detail ?? (args.endOfSegmentLocation ? "At the end of the section" : undefined),
          content: text(args.text),
        });
      } else if (operation === "replaceAllText") {
        const find = text(objectValue(args.containsText)?.text);
        const replace = text(args.replaceText);
        changes.push({
          title: replace === "" ? "Remove matching text" : "Replace matching text",
          detail:
            Array.isArray(args.pageObjectIds) && args.pageObjectIds.length ? "Selected slides" : "All matches",
          content: replace ? `“${find ?? ""}” → “${replace}”` : find,
        });
      } else if (operation === "deleteContentRange" || operation === "deleteText") {
        changes.push({ title: "Delete text", detail });
      } else if (operation === "deleteObject") {
        changes.push({ title: "Delete a slide or object" });
      } else if (
        operation === "createImage" ||
        operation === "insertInlineImage" ||
        operation === "replaceImage"
      ) {
        changes.push({
          title: operation === "replaceImage" ? "Replace an image" : "Add an image",
          detail: URL.parse(text(args.url ?? args.uri) ?? "")?.hostname,
        });
      } else if (operation === "updateTextStyle" && link) {
        changes.push({ title: "Add a link", content: link });
      } else if (
        [
          "updateTextStyle",
          "updateParagraphStyle",
          "updateShapeProperties",
          "updatePageProperties",
          "updatePageElementTransform",
          "createParagraphBullets",
          "deleteParagraphBullets",
          "createShape",
        ].includes(operation)
      ) {
        formatting.add(operation === "createShape" ? "Add shapes" : "Adjust formatting and layout");
      } else {
        // Never pass through unknown request objects or provider IDs.
        const words = /^[a-z][A-Za-z]+$/.test(operation)
          ? operation.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
          : "other changes";
        changes.push({ title: words.charAt(0).toUpperCase() + words.slice(1) });
      }
    }
  }
  if (newDeck)
    slides.forEach((slide, index) => {
      slide.title = "Slide " + (index + 1);
    });
  if (!newDeck || !slides.length) for (const title of formatting) changes.push({ title });
  return [...slides, ...changes];
}

export function googleApprovalPreview(tool: string, args: Record<string, unknown>): Preview | undefined {
  const call = googleApiCall(tool, args);
  if (!call) return;
  const address = new URL(call.url);
  const request = { method: call.method ?? "GET", url: call.url, body: call.body };
  const paths = address.pathname.split("/");
  const id = paths[3]?.replace(/:batchUpdate$/, "");
  const family = tool.split("_", 1)[0];
  const editor =
    family === "google-docs"
      ? "document"
      : family === "google-slides"
        ? "presentation"
        : family === "google-sheets"
          ? "spreadsheets"
          : undefined;
  const target = id && editor ? `https://docs.google.com/${editor}/d/${id}/edit` : undefined;

  let changes: GoogleChange[];
  if (Array.isArray(call.body?.requests)) changes = describeBatch(call.body.requests);
  else if (tool === "google-sheets_update_values" || tool === "google-sheets_get_values") {
    changes = [cellPreview(call.url, Array.isArray(call.body?.values) ? call.body.values : undefined)];
  } else if (tool === "google-drive_create_file")
    changes = [{ title: "Create a folder", content: text(call.body?.name) }];
  else if (tool === "google-docs_create_document")
    changes = [{ title: "Create a document", content: text(call.body?.title) }];
  else if (tool === "google-slides_create_presentation")
    changes = [{ title: "Create a presentation", content: text(call.body?.title) }];
  else if (tool === "google-sheets_create_spreadsheet") {
    const properties = objectValue(call.body?.properties);
    changes = [{ title: "Create a spreadsheet", content: text(properties?.title) }];
  } else if (tool === "google-drive_list_files" || tool === "gmail_list_messages")
    changes = [
      {
        title: tool === "gmail_list_messages" ? "Search email" : "Find Drive files",
        content: address.searchParams.get("q") || undefined,
      },
    ];
  else if (tool === "gmail_messages_get")
    changes = [{ title: "Read an email", detail: `Message ID ${paths[6]}` }];
  else changes = [{ title: "Google request" }];
  return { changes, target, request };
}
