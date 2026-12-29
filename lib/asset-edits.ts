import { changedMediaAccess } from "./artifact-request";
import { mediaReceipts } from "./media-status";
import { transaction } from "./db";
import { hasAssetVersions, isAssetRef, type AssetRef, type VersionedAssetKind } from "./asset-reference";
import { isPdfOperation, isPhotoOperation, type PdfOperation, type PhotoOperation } from "./asset-operations";
import { appropriateToSave } from "./family-inference";
import { liveTurn, type Scope, type Turn } from "./family-context";
import { profileToolAvailability } from "./family-content";
import { familySafeText } from "./family-policy";
import { assetVersions, findAsset, searchAssets, versionPage } from "./revisable-assets";

export const assetResearch = ["asset_search", "asset_inspect", "asset_versions"];

export function editAvailable(
  turn: Pick<Turn, "allow_workspace" | "allow_images" | "services">,
  kind: VersionedAssetKind,
) {
  const tools = profileToolAvailability(turn.services);
  return kind === "image" ? turn.allow_images && tools.images : turn.allow_workspace && tools.pdf;
}

export type AssetEdit = { kind: "image"; operation: PhotoOperation } | { kind: "pdf"; operation: PdfOperation };

export function assetEdit(command: Record<string, unknown>): AssetEdit | undefined {
  if (command.kind === "edit_photo" && isPhotoOperation(command.operation))
    return { kind: "image", operation: command.operation };
  if (command.kind === "edit_pdf" && isPdfOperation(command.operation))
    return { kind: "pdf", operation: command.operation };
}

async function sourceForEdit(
  client: Parameters<typeof liveTurn>[0],
  scope: Scope,
  turn: Turn,
  ref: AssetRef,
  edit: AssetEdit,
) {
  if (
    turn.private_google ||
    turn.origin_turn_id ||
    (turn.asset_ref && turn.asset_ref !== ref) ||
    !editAvailable(turn, edit.kind)
  )
    return;
  const asset = await findAsset(
    client,
    { ...scope, turnId: scope.id, revision: turn.context_revision, selectedRef: turn.asset_ref },
    ref,
  );
  if (asset?.kind === edit.kind) return asset;
}

export async function queueAssetEdit(scope: Scope, command: Record<string, unknown>, signal?: AbortSignal) {
  const edit = assetEdit(command);
  const ref = command.assetRef;
  if (!edit || !isAssetRef(ref)) return false;
  const original = await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    if (!turn) return;
    const source = await sourceForEdit(client, scope, turn, ref, edit);
    return { turn, source };
  });
  if (!original) return false;
  const title =
    original.source && familySafeText(original.source.title, 160)
      ? original.source.title
      : edit.kind === "image"
        ? "Edited photo"
        : "Revised PDF";
  let reason = "";
  if (!original.source)
    reason = "I couldn’t open that version for editing. Choose the file again from chat or Saved.";
  else if (edit.operation.type === "generate" && !original.turn.services?.photo.ready)
    reason = "The photo editor isn’t connected. I can still crop, rotate, resize, or add a label.";
  else {
    try {
      const approved = await appropriateToSave(
        {
          artifact: { kind: edit.kind, title, operation: edit.operation },
          question: original.turn.question,
        },
        undefined,
        scope.profileId,
        signal,
        scope.id,
      );
      if (!approved) reason = "I can’t make that edit.";
    } catch {
      reason = "I couldn’t finish checking that edit. Try again.";
    }
  }

  return transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    signal?.throwIfAborted();
    if (!turn || turn.context_revision !== original.turn.context_revision) return false;
    if (!reason && turn.access_epoch !== original.turn.access_epoch) reason = changedMediaAccess;
    if (!reason && edit.operation.type === "generate" && !turn.services?.photo.ready)
      reason = changedMediaAccess;
    const source = reason ? undefined : await sourceForEdit(client, scope, turn, ref, edit);
    const reply = source
      ? edit.kind === "image"
        ? mediaReceipts.editImage
        : mediaReceipts.editPdf
      : reason || "That version is no longer available for editing.";
    if (source) {
      await client.query(
        `INSERT INTO family_items(profile_id,kind,title,status,origin,edit_request,id,worker_version)
        VALUES($1,$2,$3,'pending',$4,$5,$6,2)`,
        [
          scope.profileId,
          edit.kind,
          title,
          edit.kind === "image" ? "generated" : null,
          JSON.stringify(edit),
          scope.id,
        ],
      );
    }
    await client.query(
      `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp(),
        asset_ref=coalesce($3,asset_ref),asset_root=$4,tool_outcomes=tool_outcomes||$5::jsonb WHERE id=$1`,
      [
        scope.id,
        reply,
        source?.ref ?? null,
        source?.root ?? null,
        JSON.stringify([{ tool: command.kind, outcome: reply, ...(source && { artifactId: scope.id }) }]),
      ],
    );
    return true;
  });
}

export async function locateAssets(
  client: Parameters<typeof liveTurn>[0],
  scope: Scope,
  turn: Turn,
  command: Record<string, unknown>,
) {
  const area = { ...scope, turnId: scope.id, revision: turn.context_revision, selectedRef: turn.asset_ref };
  if (command.kind === "asset_search") {
    if (!familySafeText(command.query, 256))
      return { message: "Use a short title or detail to find the original." };
    const kind =
      command.assetKind === "image" ||
      command.assetKind === "pdf" ||
      command.assetKind === "file" ||
      command.assetKind === "game" ||
      command.assetKind === "note"
        ? command.assetKind
        : undefined;
    const assets =
      !turn.allow_workspace && kind && kind !== "image"
        ? []
        : await searchAssets(client, area, command.query.trim(), turn.allow_workspace ? kind : "image");
    return {
      message: assets.length
        ? "Matching files. Use the exact ref. Ask which one if the request fits multiple items."
        : "No matching item.",
      assets: assets.map(({ ref, root, kind, title, description, createdAt, threadId }) => ({
        ref,
        root,
        kind,
        title,
        description,
        createdAt,
        threadId,
      })),
    };
  }
  if (!isAssetRef(command.assetRef)) return { message: "Which saved item or file do you mean?" };
  const source = await findAsset(client, area, command.assetRef);
  if (!source || (!turn.allow_workspace && source.kind !== "image"))
    return { message: "That item is unavailable." };
  if (command.kind === "asset_versions") {
    if (!hasAssetVersions(source.kind)) return { message: "Use the exact reference for this item." };
    const before =
      typeof command.before === "number" && command.before <= 2147483647 ? command.before : undefined;
    const { versions, next, original } = versionPage(await assetVersions(client, area, source, before));
    return {
      message:
        "Versions are listed newest first. The original is identified separately when it remains available.",
      versions,
      next,
      original,
    };
  }
  return { source, area };
}
