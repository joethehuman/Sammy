import { googleApiCall } from "./google-api";
import { objectValue } from "./google-gateway";

const editors = [
  {
    key: "google_drive_data",
    create: "google-drive_create_file",
    update: null,
    id: "id",
    resultId: "id",
    path: "folders",
    name: "Google Drive folder",
    createLabel: "Create folder",
    label: "Open folder in Google Drive",
  },
  {
    key: "google_docs_data",
    create: "google-docs_create_document",
    update: "google-docs_batch_update_document",
    id: "document_id",
    resultId: "documentId",
    path: "document",
    name: "Google Doc",
    createLabel: "Create document",
    label: "Open Google Doc",
  },
  {
    key: "google_sheets_data",
    create: "google-sheets_create_spreadsheet",
    update: "google-sheets_update_values",
    id: "spreadsheet_id",
    resultId: "spreadsheetId",
    path: "spreadsheets",
    name: "Google Sheet",
    createLabel: "Create spreadsheet",
    label: "Open Google Sheet",
  },
  {
    key: "google_slides_data",
    create: "google-slides_create_presentation",
    update: "google-slides_batch_update_presentation",
    id: "presentation_id",
    resultId: "presentationId",
    path: "presentation",
    name: "Google Slides presentation",
    createLabel: "Create presentation",
    label: "Open in Google Slides",
  },
] as const;

export function googleFileEditor(tool: string) {
  return editors.find((editor) => editor.create === tool || editor.update === tool);
}

const fileId = /^[\w-]{8,200}$/;

export function planGoogleFileWrite(tool: string, args: Record<string, unknown>) {
  const editor = googleFileEditor(tool);
  if (!editor) return;
  const data = objectValue(args[editor.key]);
  const first = googleApiCall(tool, args);
  if (!data || !first) return;
  const create = tool === editor.create;
  const target = (id: string) => "https://docs.google.com/" + editor.path + "/d/" + id + "/edit";
  const update = (id: string) =>
    googleApiCall(editor.update ?? "", { [editor.key]: { ...data, [editor.id]: id } });
  const population = create ? update("createdFile") : undefined;
  const requests = Array.isArray(data.requests) ? data.requests.map(objectValue) : undefined;
  if (
    requests?.some(
      (request) => !request || Object.keys(request).length !== 1 || !objectValue(Object.values(request)[0]),
    )
  )
    return;
  // An empty page filter means the entire deck in Slides. Do not broaden
  // an attempted selection into an unrestricted replacement.
  if (
    editor.path === "presentation" &&
    requests?.some((request) => {
      const pages = objectValue(request?.replaceAllText)?.pageObjectIds;
      return pages !== undefined && (!Array.isArray(pages) || !pages.length);
    })
  )
    return;
  if (create && editor.update) {
    if (!population) return;
    if (editor.path === "presentation" && !requests?.some((request) => request?.createSlide)) return;
    if (
      editor.path === "spreadsheets" &&
      !(
        Array.isArray(data.values) &&
        data.values.some(
          (row) =>
            Array.isArray(row) &&
            row.some(
              (value) =>
                typeof value === "number" ||
                typeof value === "boolean" ||
                (typeof value === "string" && value.trim()),
            ),
        )
      )
    )
      return;
  }
  const targetId = data[editor.id];
  const existingId = typeof targetId === "string" && fileId.test(targetId) ? targetId : undefined;
  const name = editor.path === "folders" ? data.name : data.title;
  const title = create && typeof name === "string" ? name : undefined;
  return {
    editor,
    create,
    first,
    population,
    title,
    target: !create && existingId ? target(existingId) : undefined,
    populate(result: unknown) {
      const created = objectValue(result);
      const id = created?.[editor.resultId];
      if (typeof id !== "string" || !fileId.test(id)) return;
      const call = update(id);
      if (!call) return;
      // Google can open a presentation with an initial slide. The submitted
      // batch defines the entire deck, including its first slide.
      if (editor.path === "presentation" && requests && Array.isArray(created?.slides)) {
        const initialSlides = created.slides.flatMap((slide) => {
          const objectId = objectValue(slide)?.objectId;
          return typeof objectId === "string" && /^[\w:-]{5,50}$/.test(objectId)
            ? [{ deleteObject: { objectId } }]
            : [];
        });
        call.body = { requests: [...requests, ...initialSlides] };
      }
      return { call, href: target(id) };
    },
  };
}

export async function runGoogleFileWrite(
  plan: NonNullable<ReturnType<typeof planGoogleFileWrite>>,
  execute: (
    call: NonNullable<ReturnType<typeof googleApiCall>>,
  ) => Promise<{ status: "complete" | "failed" | "unknown"; result?: unknown }>,
  beforePopulation: (href: string) => Promise<boolean>,
): Promise<{ status: "complete" | "failed" | "unknown"; href?: string }> {
  let href: string | undefined;
  try {
    const first = await execute(plan.first);
    if (first.status !== "complete") return { status: first.status };
    if (!plan.create) return { status: "complete", href: plan.target };
    if (plan.editor.path === "folders") {
      const id = objectValue(first.result)?.id;
      return typeof id === "string" && fileId.test(id)
        ? { status: "complete", href: "https://drive.google.com/drive/folders/" + id }
        : { status: "unknown" };
    }
    const next = plan.populate(first.result);
    if (!next) return { status: "unknown" };
    href = next.href;
    if (!(await beforePopulation(href))) return { status: "failed", href };
    const result = await execute(next.call);
    return { status: result.status, href };
  } catch {
    return { status: "unknown", href };
  }
}
