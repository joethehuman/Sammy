import type { scopedDb } from "./db-scope";
import { isEditableMedia, type AssetKind, type AssetRef } from "./asset-reference";

export type AssetDb = Pick<ReturnType<typeof scopedDb>, "query">;

// Applies to a new model request. A member may still open their own Saved
// history and refer to notes and links without project or image access.
export function canUseAsset(access: { allow_workspace?: boolean; allow_images: boolean }, kind: AssetKind) {
  return (
    kind === "note" ||
    kind === "link" ||
    Boolean(access.allow_workspace) ||
    (kind === "image" && access.allow_images)
  );
}

export type ResolvedAsset = {
  ref: AssetRef;
  root: AssetRef;
  parent: AssetRef | null;
  kind: AssetKind;
  title: string;
  description: string | null;
  createdAt: Date;
  threadId: string | null;
  deliveryTurn: string | null;
  archived: boolean;
  body: string | null;
  illustrated: boolean;
  filename: string | null;
  url: string | null;
};

const mediaQuery = (exact: boolean) => `
  SELECT 'media:'||i.id AS ref,coalesce(i.version_root,t.asset_root,'media:'||i.id) AS root,coalesce(i.version_parent,CASE WHEN t.asset_root IS NOT NULL THEN t.asset_ref END) AS parent,
    i.kind,i.title,coalesce(i.description,CASE WHEN i.kind='note' THEN left(i.body,180) END) AS description,i.created_at AS "createdAt",
    c.id AS "threadId",NULL::uuid AS "deliveryTurn",coalesce(c.archived,false) AS archived,
    i.body,(i.kind='pdf' AND (i.origin='generated' OR i.pdf_illustration IS NOT NULL)) AS illustrated,
    NULL::text AS filename,i.url, false AS hidden, false AS progress, i.favorite,
    concat_ws(' ',i.title,i.description,i.body,t.family_display_question,t.project_brief) AS search_text
  FROM family_items i
  LEFT JOIN turns t ON t.id=i.id AND t.profile_id=i.profile_id
  LEFT JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=i.profile_id
  WHERE i.profile_id=$1 AND i.kind IN ('image','pdf','note','link') AND i.status='ready' AND NOT i.private_google
    AND (t.id IS NULL OR ((t.context_revision=$2${exact ? " OR t.retained_asset_revision=$2" : ""}) AND t.status='complete' AND NOT t.private_google
         AND t.reply_withdrawn_at IS NULL AND NOT c.private_google_title))`;

const fileQuery = (exact: boolean) => `
  SELECT 'file:'||f.id AS ref,
    coalesce(CASE WHEN f.output THEN delivery.asset_root END,'file:'||coalesce(canonical.id,f.id)) AS root,
    CASE WHEN delivery.asset_root IS NOT NULL AND f.output THEN delivery.asset_ref END AS parent,
    CASE WHEN f.name ~* '[.]pdf$' THEN 'pdf' WHEN f.name ~* '[.](png|jpe?g|webp)$' THEN 'image'
         WHEN f.name ~* '[.]gbc?$' THEN 'game' ELSE 'file' END AS kind,
    coalesce(nullif(f.family_display_name,''),CASE WHEN NOT f.output THEN f.name END,'Attachment') AS title,
    CASE WHEN f.output AND delivery.context_revision=$2 THEN coalesce(left(delivery.family_display_answer,1200),project.family_display_title,c.family_display_title) END AS description,
    coalesce(delivery.answered_at,delivery.created_at) AS "createdAt",
    CASE WHEN f.output AND project.project_title IS NOT NULL THEN project.id END AS "threadId",
    CASE WHEN f.output THEN delivery.id END AS "deliveryTurn",coalesce(project.archived,c.archived) AS archived,
    NULL::text AS body,false AS illustrated,f.name AS filename,NULL::text AS url,
    f.hidden_from_saved AS hidden, f.game_save_revision>0 AS progress,f.favorite,
    concat_ws(' ',f.family_display_name,CASE WHEN NOT f.output THEN f.name END,
      project.family_display_title,t.family_display_question,delivery.family_display_question,delivery.project_brief,
      delivery.family_display_answer,left(f.reviewed_pdf_text::text,8000)) AS search_text
  FROM chat_files f JOIN turns t ON t.id=f.turn_id AND t.profile_id=f.profile_id
  JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=f.profile_id
  JOIN turns delivery ON delivery.id=coalesce(t.project_result_for,t.id) AND delivery.profile_id=f.profile_id
  JOIN conversations project ON project.id=delivery.conversation_id AND project.profile_id=f.profile_id
  LEFT JOIN LATERAL (
    SELECT original.id FROM chat_files original
    WHERE t.project_result_for IS NOT NULL AND original.profile_id=f.profile_id
      AND original.turn_id=t.project_result_for AND original.output AND original.family_preview_approved
      AND original.name=f.name ORDER BY original.position,original.id LIMIT 1
  ) canonical ON true
  WHERE f.profile_id=$1 AND ((t.context_revision=$2 AND delivery.context_revision=$2)
    ${exact ? "OR (f.output AND t.retained_asset_revision=$2 AND delivery.retained_asset_revision=$2)" : ""})
    AND NOT t.private_google AND NOT delivery.private_google AND NOT c.private_google_title AND NOT project.private_google_title
    AND t.reply_withdrawn_at IS NULL AND delivery.reply_withdrawn_at IS NULL
    AND ((f.output AND NOT delivery.project_game_draft AND f.family_preview_approved AND t.status='complete' AND delivery.status='complete'
          AND (t.project_result_for IS NULL OR canonical.id IS NOT NULL))
      OR (NOT f.output AND NOT f.requires_images AND t.origin_turn_id IS NULL AND t.project_result_for IS NULL AND t.voice_attempt_id IS NULL
          AND (t.status IN ('complete','failed','cancelled') OR t.id=$3::uuid)))`;

// Older reviewed creations survive a memory reset by exact reference only.
// Never include their conversations in search, suggestions or model history.
const mediaSelect = mediaQuery(false);
const fileSelect = fileQuery(false);

type AssetScope = {
  profileId: string;
  revision: number;
  turnId?: string;
  // From the signed-in selection or its accepted job. Never trust a model's
  // tool argument as the selection that reopens a pre-reset delivery.
  selectedRef?: AssetRef | null;
};
const params = ({ profileId, revision, turnId }: AssetScope) => [profileId, revision, turnId ?? null];

export async function findAsset(client: AssetDb, scope: AssetScope, ref: AssetRef) {
  const file = ref.startsWith("file:");
  const selected = scope.selectedRef === ref;
  const source = file
    ? fileQuery(selected) + " AND f.id=$4::uuid"
    : mediaQuery(selected) + " AND i.id=$4::uuid AND ($3::uuid IS NULL OR true)";
  const {
    rows: [asset],
  } = await client.query<ResolvedAsset>(
    `SELECT ref,root,parent,kind,title,description,"createdAt","threadId","deliveryTurn",archived,body,illustrated,filename,url
     FROM (${source}) item`,
    [...params(scope), ref.split(":")[1]],
  );
  return asset;
}

export function assetDetails(asset: ResolvedAsset) {
  const { ref, title, kind } = asset;
  const item = { ref, title, kind };
  if (kind === "note") return { ...item, text: asset.body?.slice(0, 6000) };
  if (kind === "link") return { ...item, url: asset.url, description: asset.description };
  if (kind === "game" || kind === "file") {
    return {
      ...item,
      filename: asset.filename,
      summary: asset.description,
      threadId: asset.threadId,
      archived: asset.archived,
    };
  }
  return item;
}

// One suggestion per original asset. Resolve duplicates from project delivery
// copies before ranking, and retain old version titles in the search corpus.
export async function searchAssets(
  client: AssetDb,
  scope: AssetScope,
  query: string,
  kind?: Exclude<AssetKind, "link">,
) {
  const { rows } = await client.query<ResolvedAsset>(
    `WITH candidates AS (${mediaSelect} UNION ALL ${fileSelect}), assets AS (
        SELECT a.*,coalesce(v.series,a.root) AS series,v.number FROM candidates a
        LEFT JOIN saved_versions v ON v.profile_id=$1 AND v.ref=a.ref
      ),
      matches AS (
        SELECT series,max(ts_rank_cd(to_tsvector('english',search_text),websearch_to_tsquery('english',$4))) AS score
        FROM assets WHERE NOT hidden AND kind IN ('image','pdf','file','game','note') AND ($5::text IS NULL OR kind=$5) AND NOT archived
          AND (to_tsvector('english',search_text) @@ websearch_to_tsquery('english',$4)
            OR strpos(lower(title),lower($4))>0) GROUP BY series
      )
     SELECT latest.ref,latest.root,latest.parent,latest.kind,latest.title,latest.description,
       latest."createdAt",latest."threadId",latest."deliveryTurn",latest.archived,NULL::text AS body,latest.illustrated,
       latest.filename,latest.url
     FROM matches JOIN LATERAL (
       SELECT a.* FROM assets a WHERE a.series=matches.series AND NOT a.hidden AND a.kind IN ('image','pdf','file','game','note')
         AND ($5::text IS NULL OR a.kind=$5) AND NOT a.archived
       ORDER BY a.number DESC NULLS LAST,a."createdAt" DESC,(a.ref=a.root) DESC,(a."threadId" IS NOT NULL) DESC,a.ref LIMIT 1
     ) latest ON true ORDER BY matches.score DESC,latest."createdAt" DESC,latest.ref LIMIT 6`,
    [...params(scope), query, kind ?? null],
  );
  return rows;
}

export type AssetVersion = Pick<ResolvedAsset, "ref" | "title" | "createdAt" | "parent" | "kind"> & {
  number: number;
  summary: string | null;
  format: string | null;
  favorite: boolean;
  progress: boolean;
  saved: boolean;
  copiedFrom: AssetRef | null;
  operation: "restore" | "fork" | null;
};

export async function assetVersions(client: AssetDb, scope: AssetScope, asset: ResolvedAsset, before?: number) {
  // The index identifies related deliveries. A live, authorized read still
  // determines which of those versions can be opened or shown to Sammy.
  const { rows } = await client.query<AssetVersion>(
    `WITH assets AS (
        ${mediaQuery(true)} AND (t.id IS NULL OR t.context_revision=$2 OR 'media:'||i.id=$7)
        UNION ALL
        ${fileQuery(true)} AND ((t.context_revision=$2 AND delivery.context_revision=$2) OR 'file:'||f.id=$7)
          AND t.project_result_for IS NULL
      ), related AS (
        SELECT a.ref,a.title,a.kind,a."createdAt",a.parent,a.description,a.progress,a.favorite,
          lower(substring(a.filename from '[.]([a-zA-Z0-9]{1,8})$')) AS format,
          v.number,v.copy_operation AS operation,v.copied_from, v.ref IS NOT NULL AND NOT a.hidden AS saved
        FROM assets a LEFT JOIN saved_versions v ON v.profile_id=$1 AND v.ref=a.ref
        WHERE a.kind=$5 AND (NOT a.hidden OR a.ref=$6)
          AND coalesce(v.series,a.root)=coalesce((SELECT series FROM saved_versions WHERE profile_id=$1 AND ref=$6),$4)
      )
      SELECT r.ref,r.title,r.kind,r."createdAt",r.progress,r.favorite,r.saved,r.format,r.operation,
        left(r.description,240) AS summary,coalesce(r.number,1) AS number,
        parent.ref AS parent,source.ref AS "copiedFrom"
      FROM related r LEFT JOIN related parent ON parent.ref=r.parent
      LEFT JOIN assets source ON source.ref=r.copied_from AND NOT source.hidden
      WHERE $8::int IS NULL OR coalesce(r.number,1)<$8
      ORDER BY number DESC,r."createdAt" DESC,r.ref LIMIT 51`,
    [
      ...params(scope),
      asset.root,
      asset.kind,
      asset.ref,
      scope.selectedRef === asset.ref ? asset.ref : null,
      before ?? null,
    ],
  );
  return rows;
}

export function versionPage(rows: AssetVersion[]) {
  const versions = rows.slice(0, 50);
  const original = versions.find((v) => v.number === 1)?.ref ?? null;
  return { versions, original, next: rows.length > 50 ? versions.at(-1)!.number : null };
}

export async function recentAssets(client: AssetDb, scope: AssetScope, conversation: string, workspace = true) {
  const { rows } = await client.query<Pick<ResolvedAsset, "ref" | "title" | "kind">>(
    `WITH assets AS (
       ${mediaSelect} AND t.conversation_id=$4::uuid
       UNION ALL
       ${fileSelect} AND t.conversation_id=$4::uuid
     ), latest AS (
       SELECT DISTINCT ON (coalesce(v.series,a.root)) a.ref,a.title,a.kind,a."createdAt"
       FROM assets a LEFT JOIN saved_versions v ON v.profile_id=$1 AND v.ref=a.ref
       WHERE (a.kind='image' OR ($5 AND a.kind IN ('pdf','file','game','note'))) AND NOT a.archived
       ORDER BY coalesce(v.series,a.root),v.number DESC NULLS LAST,a."createdAt" DESC,a.ref
     ) SELECT ref,title,kind FROM latest ORDER BY "createdAt" DESC,ref LIMIT 6`,
    [...params(scope), conversation, workspace],
  );
  return rows;
}

// A normal continuation may have only a thread ID. Follow the actual
// single delivery the worker loaded. A different format, extra file,
// ambiguous bundle or an item used as input stays independent.
export async function linkProjectRevision(
  client: AssetDb,
  scope: { profileId: string; id: string },
  delivery: string,
  filename: string,
) {
  await client.query(
    `UPDATE turns job SET asset_ref='file:'||f.id,asset_root=v.series
    FROM turns prior JOIN chat_files f ON f.profile_id=prior.profile_id AND f.turn_id=prior.id
    JOIN saved_versions v ON v.profile_id=f.profile_id AND v.ref='file:'||f.id
    WHERE job.profile_id=$1 AND job.id=$2 AND job.status='running' AND job.asset_ref IS NULL AND NOT job.separate_file
      AND prior.profile_id=job.profile_id AND prior.conversation_id=job.conversation_id
      AND prior.id=$3 AND prior.context_revision=job.context_revision AND prior.status='complete'
      AND prior.reply_withdrawn_at IS NULL AND NOT prior.private_google
      AND f.output AND f.family_preview_approved AND NOT f.hidden_from_saved
      AND lower(substring(f.name from '[.]([a-zA-Z0-9]+)$'))=lower(substring($4::text from '[.]([a-zA-Z0-9]+)$'))
      AND NOT EXISTS (SELECT FROM chat_files sibling WHERE sibling.turn_id=prior.id
        AND sibling.profile_id=job.profile_id AND sibling.output AND sibling.id<>f.id)`,
    [scope.profileId, scope.id, delivery, filename],
  );
}

export async function assetContent(
  client: AssetDb,
  scope: AssetScope,
  asset: ResolvedAsset,
  signal?: AbortSignal,
) {
  const id = asset.ref.split(":")[1];
  if (asset.ref.startsWith("file:")) {
    const {
      rows: [file],
    } = await client.query<{ content: Buffer; name: string }>(
      "SELECT content,name FROM chat_files WHERE profile_id=$1 AND id=$2",
      [scope.profileId, id],
    );
    if (!file) return;
    return { ...file, illustration: undefined as Buffer | undefined };
  }

  const stem =
    asset.title
      .replace(/[^\p{L}\p{N} ._-]/gu, "")
      .slice(0, 110)
      .trim()
      .replace(/\.(pdf|png|jpe?g|webp|md)$/i, "") || "Original";
  if (asset.kind === "note" || asset.kind === "link") {
    const text = asset.kind === "note" ? asset.body : asset.url;
    return text
      ? {
          name: stem + (asset.kind === "note" ? ".md" : ".txt"),
          content: Buffer.from(text),
          illustration: undefined,
        }
      : undefined;
  }
  if (!isEditableMedia(asset.kind)) return;

  const {
    rows: [media],
  } = await client.query<{ media_object_key: string | null; pdf_illustration: Buffer | null }>(
    "SELECT media_object_key,pdf_illustration FROM family_items WHERE profile_id=$1 AND id=$2 AND status='ready'",
    [scope.profileId, id],
  );
  if (!media) return;
  const { readMediaObject } = await import("./family-media-storage");
  const extension = asset.kind === "image" ? "webp" : "pdf";
  return {
    name: stem + "." + extension,
    content: await readMediaObject(scope.profileId, id, asset.kind, media.media_object_key, signal),
    illustration: media.pdf_illustration ?? undefined,
  };
}
