import sharp from "sharp";
import { renderFamilyPdf } from "./family-pdf";
import { editCheck } from "./family-review-instructions";
import { AssetEditError } from "./asset-operations";
import { checkAssetVisual } from "./asset-vision";
import { scopedDb } from "./db-scope";
import { assetContent, findAsset, type AssetDb } from "./revisable-assets";
import type { AssetRef } from "./asset-reference";
import type { AssetEdit } from "./asset-edits";
import { editPdf, recoverPrintableIllustration } from "./pdf-edit";
import { renderProjectPdf } from "./project-pdf";
import { generatePhotoEdit, transformPhoto } from "./photo-edit";
import { InferenceHttpError } from "./family-inference";
import { workspaceLimit } from "./workspace-files";

// A new PDF can consume an image without becoming a version of that
// image. Only the broker can enqueue this operation, never model JSON.
export type MediaOperation = AssetEdit | { kind: "photo_pdf"; ref: AssetRef };

export async function revisionSource(client: AssetDb, profile: string, id: string, edit: MediaOperation) {
  const {
    rows: [turn],
  } = await client.query<{ ref: AssetRef; root: AssetRef; revision: number }>(
    `SELECT t.asset_ref AS ref,t.asset_root AS root,t.context_revision AS revision
     FROM turns t JOIN profiles p ON p.id=t.profile_id
     WHERE t.id=$1 AND t.profile_id=$2 AND t.context_revision=p.context_revision
       AND t.status='complete' AND NOT t.private_google AND t.reply_withdrawn_at IS NULL
       AND CASE WHEN $3='photo_pdf' THEN p.allow_images AND p.allow_workspace AND t.asset_ref=$4
         ELSE t.asset_root IS NOT NULL AND (CASE WHEN $3='image' THEN p.allow_images ELSE p.allow_workspace END) END`,
    [id, profile, edit.kind, edit.kind === "photo_pdf" ? edit.ref : null],
  );
  const area = { profileId: profile, revision: turn?.revision };
  const source =
    turn && (await findAsset(client, { ...area, revision: turn.revision, selectedRef: turn.ref }, turn.ref));
  if (
    !turn ||
    !source ||
    (edit.kind === "photo_pdf"
      ? source.kind !== "image"
      : source.kind !== edit.kind || source.root !== turn.root)
  )
    throw new AssetEditError("The original file is no longer available or permission to edit it changed.");
  return { source, area: { profileId: profile, revision: turn.revision } };
}

type Stage = {
  id: string;
  profile: string;
  edit: MediaOperation;
  title: string;
  text?: string | null;
  draft: Buffer | null;
  started: boolean;
  reviewed: boolean;
};

export async function stageAssetRevision(
  job: Stage,
  write: (set: string, values?: unknown[]) => Promise<void>,
  signal: AbortSignal,
) {
  const { id, profile, edit, title } = job;
  const scope = scopedDb(profile);
  const { source, area } = await revisionSource(scope, profile, id, edit);
  const original = await assetContent(scope, area, source, signal);
  if (!original) throw new AssetEditError("The original file is no longer available.");
  let bytes = job.draft;
  let body: string | undefined;
  let illustration: Buffer | undefined;
  if (edit.kind === "pdf" && edit.operation.type === "replace") {
    illustration =
      original.illustration ??
      (source.illustrated
        ? await recoverPrintableIllustration(original.content).catch(() => undefined)
        : undefined);
    if (source.body === null || (source.illustrated && !illustration))
      throw new AssetEditError(
        "This PDF needs its editable source to change the text without losing its layout or artwork.",
      );
    const { find, replacement } = edit.operation;
    body = source.body.replace(find, () => replacement);
  }
  if (edit.kind === "photo_pdf") {
    illustration = original.content;
    // PDFKit natively embeds JPEG and PNG. Decode WebP losslessly.
    const metadata = await sharp(illustration).metadata();
    if (metadata.format === "webp") illustration = await sharp(illustration).rotate().png().toBuffer();
    if (illustration.length > workspaceLimit)
      throw new AssetEditError("That picture is too large for this printable.");
  }
  if (!bytes) {
    if (edit.kind === "photo_pdf") {
      bytes = await renderFamilyPdf(title, job.text ?? "", illustration);
    } else if (edit.kind === "pdf") {
      bytes = (
        await editPdf(
          original.content,
          edit.operation,
          title,
          source.body !== null && (!source.illustrated || illustration)
            ? { body: source.body, illustration }
            : undefined,
          signal,
        )
      ).bytes;
    } else if (edit.operation.type === "generate") {
      if (job.started)
        throw new AssetEditError(
          "I couldn’t confirm whether that photo edit finished. The original is still available.",
        );
      const safe = await checkAssetVisual(
        profile,
        id,
        editCheck.request,
        JSON.stringify({ title, request: edit.operation.prompt }),
        [original.content],
        signal,
      );
      if (!safe) throw new AssetEditError("I can’t make that change to the photo.");
      await revisionSource(scope, profile, id, edit);
      await write("media_generation_started=true");
      try {
        bytes = await generatePhotoEdit(profile, id, original.content, edit.operation.prompt, signal);
      } catch (error) {
        if (error instanceof InferenceHttpError && error.status === 429)
          await write("media_generation_started=false");
        if (error instanceof InferenceHttpError && [400, 401, 403, 404].includes(error.status))
          throw new AssetEditError("The photo editor couldn’t accept that request.");
        throw error;
      }
    } else bytes = await transformPhoto(original.content, edit.operation);
    if (!bytes.length || bytes.length > workspaceLimit)
      throw new AssetEditError("This revised file is too large to save.");
    await write("media_draft=$3", [bytes]);
  }
  if (!job.reviewed) {
    await revisionSource(scope, profile, id, edit);
    let passed: boolean;
    if (edit.kind === "image") {
      passed = await checkAssetVisual(
        profile,
        id,
        editCheck.image,
        JSON.stringify({ title, operation: edit.operation }),
        [original.content, bytes],
        signal,
      );
    } else {
      const pages = await renderProjectPdf(bytes);
      passed = await checkAssetVisual(
        profile,
        id,
        editCheck.pdf,
        JSON.stringify({
          title,
          operation:
            edit.kind === "photo_pdf"
              ? "Include the selected photograph once, without additional drawings."
              : edit.operation,
          pageText: pages.map((page) => page.text.slice(0, 1200)),
        }),
        pages.map((page) => page.image),
        signal,
      );
    }
    if (!passed)
      throw new AssetEditError("The revised file didn’t pass review. The original is still available.");
    await write("media_reviewed=true");
  }
  return {
    bytes,
    body,
    illustration,
    description:
      edit.kind === "photo_pdf"
        ? "Printable with your original photo"
        : edit.kind === "image"
          ? "Edited by Sammy"
          : "Revised by Sammy",
  };
}
