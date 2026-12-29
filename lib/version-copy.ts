import { randomUUID } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { directTurnScope } from "./agent-binding";
import { changedMediaAccess } from "./artifact-request";
import { type AssetRef, isAssetRef, isEditableMedia } from "./asset-reference";
import { findAsset, type ResolvedAsset } from "./revisable-assets";
import { checkpointSources } from "./project-checkpoint";
import { key, readMediaObject, spaces } from "./family-media-storage";
import { familySafeText } from "./family-policy";
import { reviewFamilyPublication } from "./family-publication";
import { lockProfile } from "./household";
import { liveTurn, type Scope } from "./family-context";
import type { DeviceWrite } from "./device-write";

type Operation = "fork" | "restore";
type Request = { profileId: string; ref: AssetRef; operation: Operation; requestId: string; title?: string };
type Actor = { userId: string } | { scope: Scope; write?: DeviceWrite };
type Grant = { context_revision: number; access_epoch: number };
type Rules = Grant & { allow_web: boolean; allow_images: boolean; allow_workspace: boolean };
function stillGranted(rules: Rules, original: Grant) {
  return (
    rules.allow_workspace &&
    rules.context_revision === original.context_revision &&
    rules.access_epoch === original.access_epoch
  );
}
type Copy = { ref: AssetRef; number: number; threadId?: string; title: string };
type Result = Copy | { error: string };
const unavailable = "I couldn’t open that version. Choose it again from Saved.";
const restricted = "The source for that version is missing or restricted. I left the original alone.";

async function receipt(client: PoolClient, request: Request, ref: AssetRef) {
  const {
    rows: [row],
  } = await client.query<{ number: number }>(
    `UPDATE saved_versions
    SET copy_operation=$3,copied_from=$4,request_id=$5 WHERE profile_id=$1 AND ref=$2 AND request_id IS NULL RETURNING number`,
    [request.profileId, ref, request.operation, request.ref, request.requestId],
  );
  if (!row) throw Error("Version was not indexed");
  return row.number;
}

// Called with the profile locked. A fork gets its own delivery, checkpoint,
// inherited tool requirements and battery-save slot in a brand new thread.
// Only approved bytes move. Never copy chat, a waiting job, or a private draft.
export async function copyProjectVersion(
  client: PoolClient,
  request: Request,
  rules: Rules,
  asset: ResolvedAsset,
  activeTurn?: string,
): Promise<Result> {
  const { profileId, ref, operation } = request;
  const fork = operation === "fork";
  if (
    asset.ref !== ref ||
    !asset.deliveryTurn ||
    !asset.threadId ||
    !rules.allow_workspace ||
    (asset.kind === "image" && !rules.allow_images)
  )
    return { error: unavailable };
  const {
    rows: [original],
  } = await client.query(
    `
    SELECT t.id,t.project_checkpoint,t.project_checkpoint_status,t.checkpoint_web,t.checkpoint_images,
      t.context_revision,c.archived,c.family_display_title AS title,v.number
    FROM chat_files f JOIN turns t ON t.profile_id=f.profile_id AND t.id=f.turn_id
    JOIN conversations c ON c.profile_id=t.profile_id AND c.id=t.conversation_id
    JOIN saved_versions v ON v.profile_id=f.profile_id AND v.ref='file:'||f.id
    WHERE f.profile_id=$1 AND f.id=$2 AND f.output AND f.family_preview_approved AND NOT f.hidden_from_saved
      AND f.family_preview_review IS DISTINCT FROM 'declined'
      AND t.id=$3 AND t.conversation_id=$4 AND (t.context_revision=$5 OR t.retained_asset_revision=$5)
      AND t.status='complete' AND NOT t.project_game_draft AND t.project_result_for IS NULL
      AND t.reply_withdrawn_at IS NULL AND NOT t.private_google AND NOT c.private_google_title AND c.project_title IS NOT NULL`,
    [profileId, ref.slice(5), asset.deliveryTurn, asset.threadId, rules.context_revision],
  );
  if (!original) return { error: unavailable };
  if ((original.checkpoint_web && !rules.allow_web) || (original.checkpoint_images && !rules.allow_images))
    return { error: restricted };
  if (asset.kind === "game") {
    if (!original.project_checkpoint || original.project_checkpoint_status !== "complete")
      return { error: restricted };
    try {
      const files = checkpointSources(original.project_checkpoint);
      if (!files.length || !files.every((f) => f.path.startsWith("game/"))) return { error: restricted };
    } catch {
      return { error: restricted };
    }
  }
  if (!fork && (original.archived || original.context_revision !== rules.context_revision))
    return { error: "Start a separate project from this version, or restore its original thread first." };
  if (
    !fork &&
    (
      await client.query(
        `SELECT 1 FROM turns t WHERE profile_id=$1 AND conversation_id=$2
    AND context_revision=$3 AND (status IN ('running','pending') OR (project_waiting_for_input AND status='complete'
      AND NOT EXISTS (SELECT FROM turns n WHERE n.profile_id=t.profile_id AND n.conversation_id=t.conversation_id
        AND n.workspace_turn AND n.created_at>t.created_at))) AND id IS DISTINCT FROM $4 LIMIT 1`,
        [profileId, asset.threadId, rules.context_revision, activeTurn ?? null],
      )
    ).rowCount
  )
    return { error: "Finish or stop the current project work before restoring a version." };
  const threadId = fork ? randomUUID() : asset.threadId;
  const title = fork
    ? request.title || String(original.title || asset.title).slice(0, 74) + " copy"
    : original.title || "Project";
  if (fork)
    await client.query(
      `INSERT INTO conversations(id,profile_id,project_title,family_display_title) VALUES($1,$2,$3,$3)`,
      [threadId, profileId, title],
    );
  const delivery = randomUUID(),
    file = randomUUID();
  const label = (fork ? "Copy of version " : "Restored version ") + original.number;
  await client.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,
      question,family_display_question,status,answer,family_display_answer,created_at,answered_at,workspace_turn,
      version_copy,memory_excluded,memory_done,requested_output,project_checkpoint,project_checkpoint_status,
      project_sources,checkpoint_web,checkpoint_images,asset_ref,asset_root)
    SELECT $1,$2,$3,$4,$5,$6,$6,'complete',$7,$7,clock_timestamp(),clock_timestamp(),true,true,true,true,requested_output,
      project_checkpoint,project_checkpoint_status,project_sources,checkpoint_web,checkpoint_images,$8,$9
    FROM turns WHERE profile_id=$2 AND id=$10`,
    [
      delivery,
      profileId,
      threadId,
      rules.context_revision,
      directTurnScope(profileId),
      fork ? "Start a separate project" : "Restore an earlier version",
      label,
      fork ? null : ref,
      fork ? null : asset.root,
      original.id,
    ],
  );
  await client.query(
    `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,
      family_display_name,family_preview_review,reviewed_pdf_text,preview_small,preview_large,game_ram,game_save_revision)
    SELECT $1,$2,$3,name,content,true,true,family_display_name,family_preview_review,reviewed_pdf_text,preview_small,preview_large,
      CASE WHEN NOT $5 THEN game_ram END,CASE WHEN $5 THEN 0 ELSE game_save_revision END
    FROM chat_files WHERE profile_id=$2 AND id=$4 AND turn_id=$6`,
    [file, profileId, delivery, ref.slice(5), fork, original.id],
  );
  const copied: AssetRef = `file:${file}`;
  return { ref: copied, number: await receipt(client, request, copied), threadId, title };
}

async function authorize(client: PoolClient, actor: Actor, request: Request) {
  const { profileId, ref } = request;
  if ("scope" in actor) {
    const turn = await liveTurn(client, actor.scope);
    if (
      !turn ||
      actor.scope.profileId !== profileId ||
      turn.reply_withdrawn_at ||
      turn.private_google ||
      turn.origin_turn_id ||
      turn.read_only
    )
      return;
    return {
      rules: turn,
      selectedRef: turn.asset_ref,
      wrongTarget: Boolean(turn.asset_ref && turn.asset_ref !== ref),
    };
  }
  // A direct restore of already reviewed bytes uses no project computer.
  // Check the signed-in actor, quiet hours and actual owner grants. Title
  // review and object storage still enforce their own prerequisites.
  await lockProfile(client, actor.userId, profileId);
  const {
    rows: [rules],
  } = await client.query<Rules>(
    `SELECT context_revision,access_epoch,allow_workspace,allow_images,allow_web FROM profiles
    WHERE id=$1 AND NOT public.sammy_quiet_now(id)`,
    [profileId],
  );
  return rules && { rules, selectedRef: ref, wrongTarget: false };
}

type Staged = { objectKey: string; priorKey: string | null; kind: "image" | "pdf" };
// Give the new item a private object of its own. A dropped response or
// permission change leaves an unclaimed upload for existing worker cleanup.
async function stageMedia(
  actor: Actor,
  request: Request,
  grant: Grant,
  signal?: AbortSignal,
): Promise<Staged | undefined> {
  const { profileId, ref } = request;
  const prepared = await transaction(async (client) => {
    const access = await authorize(client, actor, request);
    if (!access || !stillGranted(access.rules, grant) || access.wrongTarget) return;
    const source = await findAsset(
      client,
      { profileId, revision: access.rules.context_revision, selectedRef: access.selectedRef },
      ref,
    );
    if (!source || !isEditableMedia(source.kind) || (source.kind === "image" && !access.rules.allow_images))
      return;
    const {
      rows: [row],
    } = await client.query(
      `SELECT media_object_key FROM family_items WHERE profile_id=$1 AND id=$2
      AND status='ready' AND (origin IS DISTINCT FROM 'web' OR $3)`,
      [profileId, ref.slice(6), access.rules.allow_web],
    );
    if (!row) return;
    const objectKey = key(profileId, randomUUID(), source.kind);
    await client.query("INSERT INTO media_upload_cleanup(profile_id,object_key) VALUES($1,$2)", [
      profileId,
      objectKey,
    ]);
    return { objectKey, priorKey: row.media_object_key as string | null, kind: source.kind };
  });
  if (!prepared) return;
  const bytes = await readMediaObject(profileId, ref.slice(6), prepared.kind, prepared.priorKey, signal);
  const allowed = await transaction(async (client) => {
    const access = await authorize(client, actor, request);
    if (
      !access ||
      !stillGranted(access.rules, grant) ||
      access.wrongTarget ||
      (prepared.kind === "image" && !access.rules.allow_images)
    )
      return false;
    return Boolean(
      (
        await client.query(
          `SELECT FROM family_items WHERE profile_id=$1 AND id=$2 AND status='ready'
        AND media_object_key IS NOT DISTINCT FROM $3 AND (origin IS DISTINCT FROM 'web' OR $4)`,
          [profileId, ref.slice(6), prepared.priorKey, access.rules.allow_web],
        )
      ).rowCount,
    );
  });
  if (!allowed) return;
  const { client, bucket } = spaces();
  const timeout = AbortSignal.timeout(15000);
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: prepared.objectKey,
      Body: bytes,
      ACL: "private",
      CacheControl: "private, no-store",
      ContentType: prepared.kind === "pdf" ? "application/pdf" : "image/webp",
    }),
    { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  );
  return prepared;
}

async function copyMedia(
  client: PoolClient,
  request: Request,
  rules: Rules,
  source: ResolvedAsset,
  staged?: Staged,
): Promise<Result> {
  const { profileId, operation, ref } = request;
  if (
    source.kind !== "note" &&
    (!staged || staged.kind !== source.kind || (source.kind === "image" && !rules.allow_images))
  )
    return { error: unavailable };
  const fork = operation === "fork";
  const title = fork ? request.title || source.title.slice(0, 74) + " copy" : source.title;
  const id = randomUUID();
  const copied = await client.query(
    `INSERT INTO family_items(id,profile_id,kind,title,description,body,origin,source_url,
      media_object_key,pdf_illustration,preview_small,preview_large,version_root,version_parent)
    SELECT $1,$2,kind,$3,description,body,origin,source_url,$4,pdf_illustration,preview_small,preview_large,$5,$6
    FROM family_items WHERE profile_id=$2 AND id=$7 AND kind IN ('image','pdf','note') AND status='ready'
      AND NOT private_google AND media_object_key IS NOT DISTINCT FROM $8 AND (origin IS DISTINCT FROM 'web' OR $9)`,
    [
      id,
      profileId,
      title,
      staged?.objectKey ?? null,
      fork ? null : source.root,
      fork ? null : ref,
      ref.slice(6),
      staged?.priorKey ?? null,
      rules.allow_web,
    ],
  );
  if (!copied.rowCount) return { error: unavailable };
  if (
    staged &&
    !(
      await client.query(
        `DELETE FROM media_upload_cleanup WHERE profile_id=$1 AND object_key=$2
    AND cleanup_claim IS NULL AND cleanup_after>clock_timestamp()`,
        [profileId, staged.objectKey],
      )
    ).rowCount
  )
    throw Error("Media copy expired");
  const target: AssetRef = `media:${id}`;
  return { ref: target, number: await receipt(client, request, target), title };
}

async function replay(client: PoolClient, request: Request, revision: number): Promise<Result | undefined> {
  const { profileId, ref, operation, requestId } = request;
  const {
    rows: [existing],
  } = await client.query(
    `SELECT ref,number,copied_from,copy_operation FROM saved_versions
    WHERE profile_id=$1 AND request_id=$2`,
    [profileId, requestId],
  );
  if (!existing) return;
  const found = await findAsset(client, { profileId, revision }, existing.ref);
  if (existing.copied_from !== ref || existing.copy_operation !== operation || !found)
    return { error: unavailable };
  if (found.deliveryTurn && found.threadId) {
    const {
      rows: [project],
    } = await client.query("SELECT family_display_title FROM conversations WHERE profile_id=$1 AND id=$2", [
      profileId,
      found.threadId,
    ]);
    return {
      ref: found.ref,
      number: existing.number,
      title: project?.family_display_title || "Project",
      threadId: found.threadId,
    };
  }
  return { ref: found.ref, number: existing.number, title: found.title };
}

// A null result means the actor lost the live turn. Do not acknowledge the write.
export async function copyVersion(
  actor: Actor,
  request: Request,
  signal?: AbortSignal,
): Promise<Result | null> {
  const { profileId, ref, operation } = request;
  if (!isAssetRef(ref) || (operation !== "fork" && operation !== "restore")) return { error: unavailable };
  const prior = await transaction(async (client) => {
    const access = await authorize(client, actor, request);
    if (!access?.rules.allow_workspace) return { error: "Projects are unavailable right now." };
    if (access.wrongTarget) return { error: unavailable };
    const existing = await replay(client, request, access.rules.context_revision);
    if (existing) return { existing };
    const source = await findAsset(
      client,
      { profileId, revision: access.rules.context_revision, selectedRef: access.selectedRef },
      ref,
    );
    if (!source || source.kind === "link" || (source.kind === "image" && !access.rules.allow_images))
      return { error: unavailable };
    const { context_revision, access_epoch } = access.rules;
    return { kind: source.kind, grant: { context_revision, access_epoch } };
  });
  if (prior.existing) return prior.existing;
  let error = prior.error;
  if (
    !error &&
    request.title &&
    operation === "fork" &&
    (!familySafeText(request.title, 80) ||
      /[\r\n]/.test(request.title) ||
      (await reviewFamilyPublication(
        request.title,
        profileId,
        signal,
        undefined,
        "scope" in actor ? actor.scope.id : undefined,
      )) !== "allowed")
  )
    error = "Choose a different name for the copy.";
  let staged: Staged | undefined;
  if (!error && ref.startsWith("media:") && prior.grant && isEditableMedia(prior.kind)) {
    try {
      staged = await stageMedia(actor, request, prior.grant, signal);
    } catch {
      signal?.throwIfAborted();
      error = "I couldn’t copy that file. The original is still available.";
    }
  }
  if ("scope" in actor) await actor.write?.claim(signal);
  return transaction(async (client) => {
    const access = await authorize(client, actor, request);
    signal?.throwIfAborted();
    if (!access) return null;
    const { rules, selectedRef } = access;
    if (rules.allow_workspace && !access.wrongTarget) {
      const existing = await replay(client, request, rules.context_revision);
      if (existing) return existing;
    }
    if (prior.grant && !stillGranted(rules, prior.grant)) error = changedMediaAccess;
    const source =
      !error &&
      !access.wrongTarget &&
      (await findAsset(client, { profileId, revision: rules.context_revision, selectedRef }, ref));
    const result: Result =
      error || !source || source.kind === "link"
        ? { error: error || unavailable }
        : ref.startsWith("file:")
          ? await copyProjectVersion(
              client,
              request,
              rules,
              source,
              "scope" in actor ? actor.scope.id : undefined,
            )
          : await copyMedia(client, request, rules, source, staged);
    if ("scope" in actor) {
      const reply =
        "error" in result
          ? result.error
          : operation === "fork"
            ? "I made a separate copy called “" + result.title + "” in Saved. The original stayed the same."
            : "I restored it as version " + result.number + " in Saved. The other versions are still there.";
      await client.query(
        `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp()
        WHERE id=$1 AND profile_id=$3`,
        [actor.scope.id, reply, profileId],
      );
    }
    return result;
  });
}
