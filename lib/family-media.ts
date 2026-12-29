import { legacyPreview, privatePreview } from "./private-preview";
import type { PoolClient } from "pg";
import type { SavedArtwork } from "./saved-artwork";
import { workspaceLimit } from "./workspace-files";
import { revisionSource, stageAssetRevision, type MediaOperation } from "./asset-edit-worker";
import { AssetEditError } from "./asset-operations";
import { renderFamilyPdf } from "./family-pdf";
import { mediaMessage, type MediaFailure } from "./media-status";
import { householdModel, inferenceRoute } from "./household-models";
import { key, prefix, readMediaObject, spaces } from "./family-media-storage";
import {
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import sharp from "sharp";
import { db, transaction } from "./db";
import { scopedDb, setProfileScope } from "./db-scope";
import { appropriateToSave, boundedBytes, inference, InferenceHttpError } from "./family-inference";

// Callers resolve this reference against ready artwork in the authorized conversation.
export async function readArtworkFile(profile: string, item: SavedArtwork) {
  const {
    rows: [saved],
  } = await scopedDb(profile).query<{ media_object_key: string | null }>(
    "SELECT media_object_key FROM family_items WHERE profile_id=$1 AND id=$2 AND kind=$3 AND status='ready'",
    [profile, item.id, item.kind],
  );
  if (!saved) throw new Error("Missing saved artwork");
  const content = await readMediaObject(profile, item.id, item.kind, saved.media_object_key);
  const title =
    item.title
      .replace(/[^\p{L}\p{N} -]/gu, " ")
      .trim()
      .slice(0, 100) || "artwork";
  return { name: `Saved artwork - ${title}.${item.kind === "image" ? "webp" : "pdf"}`, content };
}

export async function savedThumbnail(
  profile: string,
  id: string,
  user: string,
  household: string,
  large: boolean,
) {
  const column = large ? "preview_large" : "preview_small";
  const select = `SELECT i.${column} AS preview,i.kind,i.media_object_key
    FROM family_items i JOIN profiles p ON p.id=i.profile_id
    WHERE i.profile_id=$1 AND i.id=$2 AND p.household_id=$3 AND i.kind IN ('image','pdf') AND i.status='ready'`;
  const args = [profile, id, household];
  const {
    rows: [item],
  } = await scopedDb(profile, user).query(select, args);
  if (!item || item.preview) return item?.preview as Buffer | undefined;
  return legacyPreview(() =>
    transaction(async (client) => {
      await setProfileScope(client, profile, user);
      const {
        rows: [current],
      } = await client.query(select + " FOR UPDATE OF i", args);
      if (!current || current.preview) return current?.preview as Buffer | undefined;
      const store = spaces();
      const object = await store.client.send(
        new GetObjectCommand({
          Bucket: store.bucket,
          Key: current.media_object_key ?? key(profile, id, current.kind),
        }),
        { abortSignal: AbortSignal.timeout(8000) },
      );
      if (!object.Body) return;
      const content = await boundedBytes(new Response(object.Body.transformToWebStream()), workspaceLimit);
      const preview = await privatePreview(content, current.kind);
      await client.query("UPDATE family_items SET preview_small=$2,preview_large=$3 WHERE id=$1", [
        id,
        preview.small,
        preview.large,
      ]);
      return large ? preview.large : preview.small;
    }),
  );
}

export async function mediaAccess(profileId: string, id: string, userId: string) {
  const item = await scopedDb(profileId, userId).query<{
    kind: "pdf" | "image";
    media_object_key: string | null;
  }>(
    "SELECT kind,media_object_key FROM family_items WHERE profile_id=$1 AND id=$2 AND kind IN ('image','pdf') AND status='ready'",
    [profileId, id],
  );
  if (!item.rowCount) return null;
  const { client, bucket } = spaces();
  const { kind, media_object_key } = item.rows[0];
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: media_object_key ?? key(profileId, id, kind) }),
    {
      expiresIn: 60,
    },
  );
  return { url, kind };
}

export async function purgeProfileMedia(profileId: string) {
  const { client, bucket } = spaces();
  for (;;) {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix(profileId), MaxKeys: 1000 }),
    );
    const Objects = (page.Contents ?? []).flatMap((obj) => (obj.Key ? [{ Key: obj.Key }] : []));
    if (!Objects.length) return;
    const deleted = await client.send(
      new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects, Quiet: true } }),
    );
    if (deleted.Errors?.length) throw new Error("Image cleanup needs retry.");
  }
}

class Unpublishable extends Error {}
const commonsAgent = { "User-Agent": "SammyFamilyAgent/1.0" };
function plain(value: unknown) {
  return typeof value === "string"
    ? value
        .replace(/<[^>]*>/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 280)
    : "";
}

export async function findCommonsImage(query: string, signal?: AbortSignal) {
  const api = new URL("https://commons.wikimedia.org/w/api.php");
  api.search = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    generator: "search",
    gsrnamespace: "6",
    gsrlimit: "8",
    gsrsearch: `${query} filetype:bitmap`,
    prop: "imageinfo",
    iiprop: "mime|url|extmetadata",
    iiextmetadatafilter: "Artist|Credit|LicenseShortName|LicenseUrl",
    iiurlwidth: "900",
  }).toString();
  const lookupTimeout = AbortSignal.timeout(10_000);
  const res = await fetch(api, {
    headers: commonsAgent,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, lookupTimeout]) : lookupTimeout,
  });
  const data = JSON.parse((await boundedBytes(res, 300_000)).toString("utf8"));
  const deadline = AbortSignal.timeout(25_000);
  for (const page of data?.query?.pages ?? []) {
    signal?.throwIfAborted();
    if (deadline.aborted) break;
    const info = page?.imageinfo?.[0];
    if (!info || !["image/jpeg", "image/png", "image/webp"].includes(info.mime)) continue;
    const meta = info.extmetadata;
    const license = plain(meta?.LicenseShortName?.value);
    const artist = plain(meta?.Artist?.value);
    if (!/^(?:public domain|CC0|CC BY(?:-SA)? [\d.]+)$/i.test(license) || (!artist && /^cc by/i.test(license)))
      continue;
    const source = URL.parse(info.descriptionurl);
    if (source?.origin !== "https://commons.wikimedia.org" || source.username || source.password) continue;
    let picture = URL.parse(info.thumburl || info.url);
    let bytes: Buffer | undefined;
    const thumbnailTimeout = AbortSignal.any([deadline, AbortSignal.timeout(8_000)]);
    const thumbnailSignal = signal ? AbortSignal.any([signal, thumbnailTimeout]) : thumbnailTimeout;
    for (let hop = 0; picture && hop < 3; hop++) {
      if (
        !["https://upload.wikimedia.org", "https://thumb.wikimedia.org"].includes(picture.origin) ||
        picture.username ||
        picture.password
      )
        break;
      try {
        const response = await fetch(picture, {
          headers: commonsAgent,
          redirect: "manual",
          signal: thumbnailSignal,
        });
        const redirect = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && redirect) {
          await response.body?.cancel();
          picture = URL.parse(redirect, picture);
          continue;
        }
        if (!response.ok) await response.body?.cancel();
        else bytes = await boundedBytes(response, 10_000_000);
      } catch {
        signal?.throwIfAborted();
        // A broken thumbnail should not discard the other licensed results.
        break;
      }
      break;
    }
    if (!bytes) continue;
    const licenseUrl = plain(meta?.LicenseUrl?.value);
    const copyright = /^https?:\/\/creativecommons\.org\/[a-zA-Z0-9/.\-]+$/.test(licenseUrl)
      ? licenseUrl.replace(/^http:/, "https:")
      : "";
    return {
      bytes,
      source: source.href,
      description: [artist, license, copyright, "Wikimedia Commons · resized for Sammy"]
        .filter(Boolean)
        .join(" · "),
    };
  }
  throw new Unpublishable("No suitable licensed image found.");
}

export class ImageGenerationError extends Error {
  constructor(readonly failure: MediaFailure) {
    super(mediaMessage({ kind: "image", status: "failed", failure }));
  }
}

async function generateImage(prompt: string, profile: string, signal?: AbortSignal, turnId?: string) {
  const model = await householdModel(profile, "image", undefined, turnId);
  const started = Date.now();
  const data = await inference(
    "images/generations",
    {
      model,
      prompt,
      n: 1,
      size: "1024x1024",
      quality: "high",
      output_format: "webp",
    },
    20_000_000,
    185_000,
    profile,
    signal,
  ).catch((error: unknown) => {
    const route = inferenceRoute(model);
    const status = error instanceof InferenceHttpError ? error.status : undefined;
    const category =
      error instanceof InferenceHttpError
        ? (error.category ?? "http")
        : signal?.aborted
          ? "aborted"
          : error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "transport_or_response";
    console.warn(
      JSON.stringify({
        source: "sammy_media",
        stage: "generation",
        turnId,
        model: route.model,
        provider: route.provider,
        credentialRoute: route.provider === "openai" ? "direct" : "digitalocean",
        status,
        category,
        elapsedMs: Date.now() - started,
      }),
    );
    if (status && [400, 401, 403, 404, 422].includes(status))
      throw new ImageGenerationError(
        category === "policy" ? "policy" : status === 401 || status === 403 ? "access" : "rejected",
      );
    // Only a rate limit is known to precede acceptance. An ambiguous
    // response must not enqueue a second generation or promise one.
    if (status === 429) throw error;
    throw new ImageGenerationError("unconfirmed");
  });
  const image = data?.data?.[0]?.b64_json;
  if (typeof image !== "string" || !image) throw new Unpublishable("Unsupported image format.");
  return { bytes: Buffer.from(image, "base64"), source: null, description: "Generated by Sammy" };
}

type Job = { item_id: string; owner_profile: string; claim: string };
type Picture = { image: Buffer; source: string | null; description: string };
type PermissionRow = { allow_web: boolean; allow_images: boolean; allow_workspace: boolean };
type ImageRow = {
  kind: "image" | "pdf";
  body: string | null;
  status: string;
  attempts: number;
  job_input: string;
  origin: "web" | "generated" | null;
  title: string;
  media_generation_started: boolean;
  media_draft: Buffer | null;
  media_draft_description: string | null;
  media_draft_source: string | null;
  media_reviewed: boolean;
  media_object_key: string | null;
  edit_request: MediaOperation | null;
};
function checkMediaPermission(
  row: { kind?: ImageRow["kind"]; origin: ImageRow["origin"] },
  rules: PermissionRow | undefined,
) {
  if (!rules || (row.kind === "pdf" && !rules.allow_workspace))
    throw new Unpublishable("File creation disabled.");
  if ((row.origin === "web" && !rules.allow_web) || (row.origin === "generated" && !rules.allow_images))
    throw new Unpublishable("Image tool disabled.");
}

async function mediaPermission(profile: string, row: { kind?: ImageRow["kind"]; origin: ImageRow["origin"] }) {
  const scope = scopedDb(profile);
  const {
    rows: [rules],
  } = await scope.query<PermissionRow>(
    "SELECT allow_web,allow_images,allow_workspace FROM profiles WHERE id=$1",
    [profile],
  );
  checkMediaPermission(row, rules);
}

async function prepareImage(
  row: Pick<ImageRow, "origin" | "job_input">,
  profile: string,
  signal?: AbortSignal,
  turnId?: string,
): Promise<Picture> {
  const picture =
    row.origin === "web"
      ? await findCommonsImage(row.job_input, signal)
      : await generateImage(row.job_input, profile, signal, turnId);
  signal?.throwIfAborted();
  try {
    const decoded = sharp(picture.bytes, { limitInputPixels: 32_000_000, failOn: "warning", animated: false });
    const metadata = await decoded.metadata();
    if (!["jpeg", "png", "webp"].includes(metadata.format ?? "")) throw new Error("Unsupported image.");
    const image = await decoded
      .rotate()
      .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer();
    if (image.length > workspaceLimit) throw new Error("Image exceeds size limit.");
    return { image, source: picture.source, description: picture.description };
  } catch {
    throw new Unpublishable("Unsupported image format.");
  }
}

async function reviewImage(
  picture: Picture,
  title: string,
  profile: string,
  signal?: AbortSignal,
  turnId?: string,
) {
  const preview = await sharp(picture.image)
    .resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true })
    .jpeg()
    .toBuffer();
  if (
    !(await appropriateToSave(
      { kind: "image", title, description: picture.description },
      preview,
      profile,
      signal,
      turnId,
    ))
  ) {
    throw new Unpublishable("Image was declined.");
  }
}

async function reviewedImage(
  row: Pick<ImageRow, "origin" | "job_input" | "title">,
  profile: string,
  turnId: string,
) {
  await mediaPermission(profile, row);
  const picture = await prepareImage(row, profile, undefined, turnId);
  await reviewImage(picture, row.title, profile, undefined, turnId);
  return picture;
}
export async function reviewedWebPhoto(query: string, profile: string, turnId: string) {
  const result = await reviewedImage({ origin: "web", job_input: query, title: query }, profile, turnId);
  return { bytes: result.image, credit: result.description, url: result.source };
}

export async function reviewedIllustration(brief: string, profile: string, turnId: string) {
  const picture = await reviewedImage({ origin: "generated", job_input: brief, title: brief }, profile, turnId);
  return sharp(picture.image).flatten({ background: "white" }).png().toBuffer();
}

// A project can enqueue more than one item. Its completion card also carries
// the original receipts, so either conversation can explain the final outcome.
export async function recordMediaOutcome(
  sql: PoolClient,
  profile: string,
  id: string,
  tool: string,
  outcome: string,
) {
  await sql.query(
    `UPDATE turns SET tool_outcomes=tool_outcomes||$4::jsonb
     WHERE profile_id=$1 AND (id=$2 OR tool_outcomes @> $3::jsonb)`,
    [profile, id, JSON.stringify([{ artifactId: id }]), JSON.stringify([{ tool, outcome }])],
  );
}

function failureCode(error: unknown): MediaFailure {
  if (error instanceof ImageGenerationError) return error.failure;
  if (error instanceof Error) {
    if (error.message === "Image was declined.") return "review";
    if (error.message === "Image tool disabled." || error.message === "File creation disabled.")
      return "disabled";
  }
  return "failed";
}

export function mediaFailureReason(error: unknown, kind: string, origin: string | null) {
  if (error instanceof ImageGenerationError)
    return mediaMessage({ kind: kind === "pdf" ? "pdf" : "image", status: "failed", failure: error.failure });
  const message = error instanceof Error ? error.message : "";
  if (message === "Image tool disabled.") return "Parental controls disabled this image capability.";
  if (message === "File creation disabled.") return "Parental controls have turned off file creation.";
  if (message === "Image was declined.") return "Family content review declined the image.";
  if (message === "No suitable licensed image found.") return "I couldn’t find a suitable licensed web image.";
  if (message === "Unsupported image format.") return "I couldn’t read the returned image.";
  if (error instanceof AssetEditError) return error.message;
  if (message === "Image storage needs setup.") return "Storage for saved files hasn’t been set up.";
  if (kind === "pdf") return "I couldn’t finish creating and saving the PDF.";
  return origin === "generated"
    ? "I couldn’t finish generating and saving the image."
    : "I couldn’t retrieve and save the web image.";
}

class LostMediaClaim extends Error {}
const currentClaim = "id=$1 AND lease_token=$2 AND status='pending' AND lease_until>clock_timestamp()";

function leasedWrite(scope: ReturnType<typeof scopedDb>, job: Job) {
  return async (columns: string, values: unknown[] = []) => {
    const changed = await scope.query(`UPDATE family_items SET ${columns} WHERE ${currentClaim}`, [
      job.item_id,
      job.claim,
      ...values,
    ]);
    if (!changed.rowCount) throw new LostMediaClaim();
  };
}

async function stagedPicture(
  row: ImageRow,
  job: Job,
  write: ReturnType<typeof leasedWrite>,
  signal: AbortSignal,
) {
  if (!row.origin) return null;
  const profile = job.owner_profile;
  let picture: Picture;
  if (row.media_draft) {
    picture = {
      image: row.media_draft,
      source: row.media_draft_source,
      description: row.media_draft_description ?? "",
    };
  } else {
    if (row.origin === "generated") {
      // A lost response cannot establish whether generation took place. Only
      // retry provider rejections that explicitly precede accepting the work.
      if (row.media_generation_started) throw new ImageGenerationError("unconfirmed");
      await write("media_generation_started=true");
    }
    try {
      picture = await prepareImage(row, profile, signal, job.item_id);
    } catch (error) {
      if (row.origin === "generated" && error instanceof InferenceHttpError && error.status === 429) {
        await write("media_generation_started=false");
      }
      throw error;
    }
    await write("media_draft=$3,media_draft_description=$4,media_draft_source=$5", [
      picture.image,
      picture.description,
      picture.source,
    ]);
  }
  if (!row.media_reviewed) {
    await mediaPermission(profile, row);
    signal.throwIfAborted();
    await reviewImage(picture, row.title, profile, signal, job.item_id);
    await write("media_reviewed=true");
  }
  return picture;
}

async function processImage(job: Job) {
  const profile = job.owner_profile;
  const id = job.item_id;
  const scope = scopedDb(profile);
  const {
    rows: [row],
  } = await scope.query<ImageRow>(
    `SELECT kind,body,status,attempts,job_input,origin,title,media_generation_started,media_draft,
            media_draft_description,media_draft_source,media_reviewed,media_object_key,edit_request
     FROM family_items WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
    [id, job.claim],
  );
  if (!row) return;
  const abort = new AbortController();
  const write = leasedWrite(scope, job);
  let renewal: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (renewal || abort.signal.aborted) return;
    renewal = write("lease_until=clock_timestamp()+interval '4 minutes'")
      .catch((error) => abort.abort(error))
      .finally(() => {
        renewal = undefined;
      });
  }, 30_000);
  heartbeat.unref();
  try {
    const { client, bucket } = spaces();
    if (row.status === "deleting") {
      await client.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: row.media_object_key ?? key(profile, id, row.kind) }),
        { abortSignal: AbortSignal.timeout(15_000) },
      );
      await scope.query(
        "DELETE FROM family_items WHERE id=$1 AND lease_token=$2 AND status='deleting' AND lease_until>clock_timestamp()",
        [id, job.claim],
      );
      return;
    }
    await mediaPermission(profile, row);
    const revision = row.edit_request
      ? await stageAssetRevision(
          {
            id,
            profile,
            edit: row.edit_request,
            title: row.title,
            text: row.body,
            draft: row.media_draft,
            started: row.media_generation_started,
            reviewed: row.media_reviewed,
          },
          write,
          abort.signal,
        )
      : undefined;
    const picture = revision ? null : await stagedPicture(row, job, write, abort.signal);
    const pdf = row.kind === "pdf";
    const content =
      revision?.bytes ??
      (pdf
        ? await renderFamilyPdf(
            row.title,
            row.body ?? "",
            picture ? await sharp(picture.image).flatten({ background: "white" }).png().toBuffer() : undefined,
          )
        : picture?.image);
    if (!content || content.length > workspaceLimit)
      throw new Unpublishable("Missing or oversized file content.");
    await mediaPermission(profile, row);
    abort.signal.throwIfAborted();
    const preview = await privatePreview(content, row.kind);
    const objectKey = key(profile, `${id}-${job.claim}`, row.kind);
    const registered = await scope.query(
      `INSERT INTO media_upload_cleanup (profile_id,object_key)
       SELECT $3,$4 WHERE EXISTS (SELECT 1 FROM family_items WHERE ${currentClaim})`,
      [id, job.claim, profile, objectKey],
    );
    if (!registered.rowCount) throw new LostMediaClaim();
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: content,
        ContentType: pdf ? "application/pdf" : "image/webp",
        CacheControl: "private, no-store",
        ACL: "private",
      }),
      { abortSignal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) },
    );

    await transaction(async (sql) => {
      await setProfileScope(sql, profile);
      const {
        rows: [rules],
      } = await sql.query<PermissionRow>(
        "SELECT allow_web,allow_images,allow_workspace FROM profiles WHERE id=$1 FOR UPDATE",
        [profile],
      );
      checkMediaPermission(row, rules);
      if (row.edit_request) await revisionSource(sql, profile, id, row.edit_request);
      const protectedUpload = await sql.query(
        `DELETE FROM media_upload_cleanup
         WHERE object_key=$1 AND cleanup_claim IS NULL AND cleanup_after>clock_timestamp()`,
        [objectKey],
      );
      if (!protectedUpload.rowCount) throw new LostMediaClaim();
      const published = await sql.query(
        `UPDATE family_items SET status='ready',description=$3,source_url=$4,media_object_key=$5,preview_small=$6,preview_large=$7,
           job_input=NULL,edit_request=NULL,lease_until=NULL,lease_token=NULL,
           body=coalesce($8,body),pdf_illustration=$9
         WHERE ${currentClaim} AND (origin IS NULL OR media_reviewed)`,
        [
          id,
          job.claim,
          revision?.description ?? picture?.description ?? null,
          picture?.source ?? null,
          objectKey,
          preview.small,
          preview.large,
          revision?.body ?? null,
          pdf ? (revision?.illustration ?? picture?.image ?? null) : null,
        ],
      );
      if (!published.rowCount) throw new LostMediaClaim();
      await recordMediaOutcome(
        sql,
        profile,
        id,
        row.kind,
        "The " + (pdf ? "PDF" : "image") + " is ready in Saved items.",
      );
    });
  } catch (error) {
    if (error instanceof LostMediaClaim) return;
    const final =
      row.status !== "deleting" &&
      (error instanceof Unpublishable ||
        error instanceof ImageGenerationError ||
        error instanceof AssetEditError ||
        row.attempts >= 3);
    await transaction(async (sql) => {
      await setProfileScope(sql, profile);
      await sql.query("SELECT id FROM profiles WHERE id=$1 FOR UPDATE", [profile]);
      const changed = await sql.query(
        `UPDATE family_items SET status=CASE WHEN $3 THEN 'failed' ELSE status END,media_failure=$4,
         job_input=CASE WHEN $3 THEN NULL ELSE job_input END,edit_request=CASE WHEN $3 THEN NULL ELSE edit_request END,lease_token=NULL,lease_until=now()+interval '1 minute'
         WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
        [id, job.claim, final, final ? failureCode(error) : null],
      );
      if (final && changed.rowCount)
        await recordMediaOutcome(sql, profile, id, row.kind, mediaFailureReason(error, row.kind, row.origin));
    });
  } finally {
    clearInterval(heartbeat);
    await renewal;
  }
}

async function cleanupUnpublishedMedia() {
  const {
    rows: [upload],
  } = await db.query<{ object_key: string; claim: string }>("SELECT * FROM public.sammy_claim_media_cleanup()");
  if (!upload) return;
  const { client, bucket } = spaces();
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: upload.object_key }), {
    abortSignal: AbortSignal.timeout(15_000),
  });
  await db.query("SELECT public.sammy_finish_media_cleanup($1,$2)", [upload.object_key, upload.claim]);
}

export function startFamilyMediaWorker() {
  let active: Promise<void> | undefined;
  const tick = () => {
    if (active) return;
    const processNext = async () => {
      const { rows } = await db.query<Job>("SELECT * FROM public.sammy_claim_image(true,3)");
      if (rows[0]) await processImage(rows[0]);
    };
    active = Promise.allSettled([processNext(), cleanupUnpublishedMedia()])
      .then((results) => {
        if (results.some((result) => result.status === "rejected"))
          console.warn("Family media worker unavailable.");
      })
      .finally(() => {
        active = undefined;
      });
  };
  const timer = setInterval(tick, 10_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
