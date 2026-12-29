import { objectValue } from "./google-gateway";

type Params = Record<string, unknown>;
type Call = { url: string; method?: "POST" | "PUT"; body?: Params; gmailText?: boolean };
const id = (value: unknown) => (typeof value === "string" && /^[\w-]{8,200}$/.test(value) ? value : undefined);
const text = (value: unknown, limit = 250) =>
  typeof value === "string" && value.trim() && value.length <= limit ? value : undefined;
const maximum = (value: unknown, fallback: number) =>
  Number.isInteger(value) && Number(value) > 0 ? Math.min(Number(value), 25) : fallback;

export function googleApiCall(tool: string, params: Params): Call | undefined {
  const drive = objectValue(params.google_drive_data);
  const docs = objectValue(params.google_docs_data);
  const sheets = objectValue(params.google_sheets_data);
  const slides = objectValue(params.google_slides_data);
  const gmail = objectValue(params.gmail_data);
  const driveUrl = "https://www.googleapis.com/drive/v3/files";
  const docsUrl = "https://docs.googleapis.com/v1/documents";
  const sheetsUrl = "https://sheets.googleapis.com/v4/spreadsheets";
  const slidesUrl = "https://slides.googleapis.com/v1/presentations";
  const mailUrl = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
  switch (tool) {
    case "google-drive_list_files": {
      if (!drive) return;
      const query = text(drive.query, 500);
      return {
        url:
          driveUrl +
          "?" +
          new URLSearchParams({
            q: query ? "trashed=false and (" + query + ")" : "trashed=false",
            pageSize: String(maximum(drive.page_size, 10)),
            fields: "nextPageToken,files(id,name,mimeType,webViewLink)",
          }),
      };
    }
    case "google-drive_create_file": {
      const name = text(drive?.name);
      if (name)
        return {
          url: driveUrl + "?fields=id,name,mimeType,webViewLink",
          method: "POST",
          body: { name, mimeType: "application/vnd.google-apps.folder" },
        };
      return;
    }
    case "google-docs_get_document": {
      const document = id(docs?.document_id);
      if (document)
        return {
          url:
            docsUrl +
            "/" +
            document +
            "?" +
            new URLSearchParams({
              fields: "documentId,title,body(content(paragraph(elements(textRun(content)))))",
            }),
        };
      return;
    }
    case "google-slides_get_presentation": {
      const presentation = id(slides?.presentation_id);
      if (presentation)
        return {
          url:
            slidesUrl +
            "/" +
            presentation +
            "?" +
            new URLSearchParams({
              fields:
                "presentationId,title,slides(objectId,pageElements(objectId,shape(text(textElements(textRun(content))))))",
            }),
        };
      return;
    }
    case "google-docs_create_document": {
      const title = text(docs?.title);
      if (title) return { url: docsUrl, method: "POST", body: { title } };
      return;
    }
    case "google-docs_batch_update_document": {
      const document = id(docs?.document_id);
      if (document && Array.isArray(docs?.requests) && docs.requests.length)
        return {
          url: docsUrl + "/" + document + ":batchUpdate",
          method: "POST",
          body: { requests: docs.requests },
        };
      return;
    }
    case "google-sheets_create_spreadsheet": {
      const title = text(sheets?.title);
      if (title)
        return {
          url: sheetsUrl,
          method: "POST",
          body: {
            properties: {
              title,
              locale: text(sheets?.locale, 40),
              timeZone: text(sheets?.time_zone, 100),
            },
          },
        };
      return;
    }
    case "google-sheets_get_values":
    case "google-sheets_update_values": {
      const spreadsheet = id(sheets?.spreadsheet_id),
        range = text(sheets?.range, 250);
      if (!spreadsheet || !range || range === "." || range === "..") return;
      const url = sheetsUrl + "/" + spreadsheet + "/values/" + encodeURIComponent(range);
      if (tool === "google-sheets_get_values") return { url };
      if (Array.isArray(sheets?.values) && sheets.values.every((row) => Array.isArray(row))) {
        const mode = sheets.value_input_option === "USER_ENTERED" ? "USER_ENTERED" : "RAW";
        return { url: url + "?valueInputOption=" + mode, method: "PUT", body: { values: sheets.values } };
      }
      return;
    }
    case "google-slides_create_presentation": {
      const title = text(slides?.title);
      // Retain the file ID and default slide placeholders without the full theme and layout payload.
      if (title)
        return {
          url:
            slidesUrl +
            "?" +
            new URLSearchParams({
              fields:
                "presentationId,title,pageSize,slides(objectId,pageElements(objectId,shape(placeholder(type))))",
            }),
          method: "POST",
          body: { title },
        };
      return;
    }
    case "google-slides_batch_update_presentation": {
      const presentation = id(slides?.presentation_id);
      if (presentation && Array.isArray(slides?.requests) && slides.requests.length)
        return {
          url: slidesUrl + "/" + presentation + ":batchUpdate",
          method: "POST",
          body: { requests: slides.requests },
        };
      return;
    }
    case "gmail_list_messages": {
      if (!gmail) return;
      return {
        url:
          mailUrl +
          "?" +
          new URLSearchParams({
            q: text(gmail.query, 500) ?? "",
            maxResults: String(maximum(gmail.max_results, 10)),
          }),
      };
    }
    case "gmail_messages_get": {
      const message = id(gmail?.resource_id);
      if (message)
        return {
          url:
            mailUrl +
            "/" +
            message +
            "?format=full&fields=id,threadId,snippet,payload(headers,mimeType,body/data,parts(mimeType,body/data,parts(mimeType,body/data)))",
          gmailText: true,
        };
      return;
    }
    case "gmail_send_message": {
      if (typeof gmail?.raw_mime === "string")
        return { url: mailUrl + "/send", method: "POST", body: { raw: gmail.raw_mime } };
      return;
    }
  }
}

function readableGoogleMail(data: unknown) {
  const message = objectValue(data);
  const payload = objectValue(message?.payload);
  const parts: string[] = [];
  function collect(value: unknown, depth: number) {
    const part = objectValue(value);
    if (!part || depth > 5 || parts.length >= 8) return;
    const encoded = objectValue(part.body)?.data;
    if (part.mimeType === "text/plain" && typeof encoded === "string" && encoded.length <= 80_000)
      parts.push(Buffer.from(encoded, "base64url").toString("utf8").slice(0, 10_000));
    if (Array.isArray(part.parts)) part.parts.slice(0, 20).forEach((child) => collect(child, depth + 1));
  }
  collect(payload, 0);
  const headers = Array.isArray(payload?.headers)
    ? payload.headers.filter((header) => {
        const name = objectValue(header)?.name;
        return typeof name === "string" && ["from", "to", "date", "subject", "cc"].includes(name.toLowerCase());
      })
    : [];
  return {
    id: message?.id,
    threadId: message?.threadId,
    snippet: message?.snippet,
    headers,
    body: parts.join("\n").slice(0, 20_000),
  };
}

export async function executeGoogleApi(call: Call, access: string) {
  const response = await fetch(call.url, {
    method: call.method ?? "GET",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(25_000),
    headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: call.body ? JSON.stringify(call.body) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status >= 500 ? "unknown" : "failed" } as const;
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader)
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > 500_000) {
          await reader.cancel();
          return { status: "complete", result: { truncated: true } } as const;
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
  const result = Buffer.concat(chunks, length).toString("utf8");
  if (call.gmailText && result)
    return { status: "complete", result: readableGoogleMail(JSON.parse(result)) } as const;
  return {
    status: "complete",
    result:
      length > 48_000
        ? { preview: result.slice(0, 24_000), truncated: true }
        : result
          ? (JSON.parse(result) as unknown)
          : null,
  } as const;
}
