import { privatePreviewResponse } from "../../../../lib/private-preview-response";
import { householdActor, uuid } from "../../../../lib/household";
import { scopedDb, setProfileScope } from "../../../../lib/db-scope";
import { transaction } from "../../../../lib/db";
import { privatePreview, legacyPreview } from "../../../../lib/private-preview";
import {
  renderProjectPdfDownload,
  renderProjectPdf,
  type ProjectPdfReading,
} from "../../../../lib/project-pdf";
import { isPng, rasterPreview } from "../../../../lib/workspace-image";
import { isImageFilename } from "../../../../lib/workspace-files";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const view = query.get("view");
  const profile = query.get("profile") ?? "";
  const headers = {
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  };
  const unavailable = () => new Response(null, { status: 404, headers });
  if (!uuid.test(id) || !uuid.test(profile)) return unavailable();
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) return unavailable();
  const scope = scopedDb(profile, actor.userId);
  const uploadPreview = view === "image" || (view === "thumbnail" && query.get("size") !== "large");
  // Project turns can contain copies of earlier outputs. Only original member turns qualify.
  const memberUpload = uploadPreview
    ? `OR (NOT f.output AND EXISTS (
       SELECT FROM turns t WHERE t.id=f.turn_id AND t.profile_id=f.profile_id AND t.origin_turn_id IS NULL
       AND t.project_result_for IS NULL AND t.voice_attempt_id IS NULL))`
    : "";
  const source = `FROM chat_files f JOIN profiles p ON p.id=f.profile_id WHERE f.id=$1 AND p.id=$2 AND p.household_id=$3
       AND (NOT f.output OR EXISTS (SELECT FROM turns t WHERE t.id=f.turn_id AND t.profile_id=f.profile_id
         AND t.status='complete' AND t.reply_withdrawn_at IS NULL))
       AND (p.conversation_mode<>'managed' OR (f.output AND f.family_preview_approved) ${memberUpload})`;
  const args = [id, profile, actor.householdId];
  if (view === "thumbnail") {
    const large = query.get("size") === "large";
    const column = large ? "preview_large" : "preview_small";
    const {
      rows: [cached],
    } = await scope.query(`SELECT f.${column} AS preview ${source}`, args);
    if (!cached) return unavailable();
    try {
      const bytes =
        cached.preview ??
        (await legacyPreview(() =>
          transaction(async (client) => {
            await setProfileScope(client, profile, actor.userId);
            const {
              rows: [current],
            } = await client.query(
              `SELECT f.name,f.${column} AS preview,
          CASE WHEN f.${column} IS NULL THEN f.content END AS content ${source} FOR UPDATE OF f`,
              args,
            );
            if (!current || current.preview) return current?.preview;
            const pdf = /\.pdf$/i.test(current.name);
            if (!pdf && !isImageFilename(current.name)) return;
            const preview = await privatePreview(current.content, pdf ? "pdf" : "image");
            await client.query("UPDATE chat_files SET preview_small=$2,preview_large=$3 WHERE id=$1", [
              id,
              preview.small,
              preview.large,
            ]);
            return large ? preview.large : preview.small;
          }),
        ));
      return bytes ? privatePreviewResponse(request, bytes, headers) : unavailable();
    } catch {
      return unavailable();
    }
  }
  const {
    rows: [file],
  } = await scope.query<{
    name: string;
    content: Buffer | null;
    output: boolean;
    managed: boolean;
    family_display_name: string | null;
    family_preview_review: string | null;
    reviewed_pdf_text: ProjectPdfReading | null;
  }>(
    `SELECT f.name,CASE WHEN NOT $4 THEN f.content END AS content,f.output,f.family_display_name,f.family_preview_review,
       CASE WHEN $4 AND f.output AND f.family_preview_approved THEN f.reviewed_pdf_text END AS reviewed_pdf_text,
       p.conversation_mode='managed' AS managed ${source}`,
    [...args, view === "reading-text"],
  );
  if (!file) return unavailable();
  if (view === "reading-text")
    return file.reviewed_pdf_text ? Response.json(file.reviewed_pdf_text, { headers }) : unavailable();
  if (!file.content) return unavailable();
  const name = encodeURIComponent(
    file.managed ? (file.family_display_name ?? "Attachment") : file.name,
  ).replace(/'/g, "%27");
  if (view === "image") {
    if (file.output && /\.png$/i.test(file.name) && isPng(file.content)) {
      return new Response(new Uint8Array(file.content), {
        headers: {
          ...headers,
          "Content-Type": "image/png",
          "Content-Disposition": "inline; filename*=UTF-8''" + name,
        },
      });
    }
    try {
      const image = isImageFilename(file.name)
        ? await rasterPreview(file.content, file.output ? 2400 : null)
        : null;
      if (image)
        return new Response(new Uint8Array(image), { headers: { ...headers, "Content-Type": "image/jpeg" } });
    } catch {
      return unavailable();
    }
    return unavailable();
  }
  let content = file.content;
  if (file.family_preview_review === "allowed" && /\.pdf$/i.test(file.name)) {
    try {
      const pages = await renderProjectPdf(content);
      content = await renderProjectPdfDownload(pages);
    } catch {
      return unavailable();
    }
  }
  return new Response(new Uint8Array(content), {
    headers: {
      ...headers,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename*=UTF-8''" + name,
    },
  });
}
