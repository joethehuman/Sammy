import { installation, type Installation } from "./installation";
import { transaction } from "./db";
import { lockProfile } from "./household";
import { scopedDb } from "./db-scope";
import type { SavedFilter } from "./saved-filters";

export const savedItemKinds = ["link", "note", "image", "pdf", "file"] as const;
export type SavedItem = {
  id: string;
  favorite: boolean;
  version_number?: number;
  version_count?: number;
  complete_note?: boolean;
  format?: string;
  kind: (typeof savedItemKinds)[number];
  title: string;
  description: string | null;
  body: string | null;
  url: string | null;
  source_url: string | null;
  origin: "generated" | "web" | null;
  status: "pending" | "ready" | "failed";
  created_at: Date;
};
export type SavedMenuItem = Pick<SavedItem, "id" | "kind" | "favorite"> & { source_url?: string | null };
export type SavedCursor = { at: string; id: string; kind: SavedItem["kind"] };
export const savedPageSize = 24;

export async function listSavedItems(profileId: string, userId: string) {
  return (await readSavedItems(profileId, userId)).items;
}

export async function savedVersion(db: ReturnType<typeof scopedDb>, profile: string) {
  const {
    rows: [row],
  } = await db.query<{ version: string }>(
    `SELECT coalesce(r.revision,0)::text AS version FROM profiles p
       LEFT JOIN history_revisions r ON r.profile_id=p.id AND r.scope_key='saved' WHERE p.id=$1`,
    [profile],
  );
  return row?.version;
}

// Both the gallery and household overview use $1 for the scoped profile.
// Resolve visibility and version grouping before counting a saved creation.
const savedSeries = `WITH candidates AS (
  SELECT i.id,i.kind,i.title,i.description,i.body,i.url,i.source_url,i.origin,i.status,i.created_at,
    i.favorite,NULL::text AS format,'media:'||i.id AS ref,
    CASE WHEN i.status<>'ready' THEN t.asset_root END AS pending_root,
    t.context_revision IS NOT NULL AND t.context_revision<>p.context_revision AS exact_only
  FROM family_items i JOIN profiles p ON p.id=i.profile_id
  LEFT JOIN turns t ON t.id=i.id AND t.profile_id=i.profile_id
  WHERE i.profile_id=$1 AND i.status<>'deleting' AND NOT i.private_google
    AND t.reply_withdrawn_at IS NULL AND NOT coalesce(t.private_google,false)
  UNION ALL
  SELECT f.id,'file',
    CASE WHEN p.conversation_mode='managed' THEN coalesce(f.family_display_name,'Attachment') ELSE f.name END,
    CASE WHEN p.conversation_mode='managed' THEN c.family_display_title ELSE c.project_title END,
    NULL,NULL,NULL,NULL,'ready',coalesce(t.answered_at,t.created_at),f.favorite,
    lower(substring(f.name from '[.]([a-zA-Z0-9]{1,8})$')),'file:'||f.id,NULL,
    t.context_revision<>p.context_revision
  FROM chat_files f JOIN turns t ON t.id=f.turn_id AND t.profile_id=f.profile_id
  JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=f.profile_id
  JOIN profiles p ON p.id=f.profile_id
  WHERE f.profile_id=$1 AND f.output AND NOT f.hidden_from_saved
    AND (p.conversation_mode<>'managed' OR f.family_preview_approved)
    AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND c.project_title IS NOT NULL
    AND NOT t.private_google AND NOT c.private_google_title
    AND t.project_result_for IS NULL AND NOT t.project_game_draft
), series_items AS (
  -- After a context reset, older deliveries remain individually selectable.
  SELECT s.*,CASE WHEN s.exact_only THEN 'exact:'||s.ref ELSE coalesce(v.series,s.pending_root,s.ref) END AS series,
    coalesce(v.number,1) AS version_number
  FROM candidates s LEFT JOIN saved_versions v ON v.profile_id=$1 AND v.ref=s.ref
)`;

export const savedCountSql = `${savedSeries}
  SELECT count(DISTINCT series)::int FROM series_items WHERE status='ready'`;

export async function readSavedItems(
  profileId: string,
  userId: string,
  options: {
    kind?: SavedFilter;
    search?: string;
    before?: SavedCursor;
    ids?: string[];
    pages?: number;
    version?: string;
  } = {},
) {
  const db = scopedDb(profileId, userId);
  const { kind = "all", before, ids } = options;
  // Reading the version first ensures a concurrent save can only cause
  // an extra reconciliation, never a missed card.
  const version = options.version ?? (await savedVersion(db, profileId));
  const limit = savedPageSize * Math.max(1, Math.min(options.pages ?? 1, 4));
  const terms = options.search?.slice(0, 200).toLowerCase().trim().split(/\s+/u).filter(Boolean) ?? [];
  const { rows } = await db.query<SavedItem & { cursor_at: string }>(
    `${savedSeries}, indexed AS (
       SELECT s.*,
         NOT EXISTS (SELECT FROM unnest($3::text[]) term
           WHERE strpos(lower(concat_ws(' ',s.title,s.description,s.body,s.url,s.source_url)),term)=0) AS matches
       FROM series_items s
     ), saved AS (
       SELECT *,count(*) FILTER (WHERE status='ready') OVER w AS version_count,
         bool_or(matches) OVER w AS found, bool_or(favorite) OVER w AS starred,
         row_number() OVER (PARTITION BY series ORDER BY (status='ready') DESC,version_number DESC,created_at DESC,id) AS position
       FROM indexed WINDOW w AS (PARTITION BY series)
     ) SELECT id,kind,title,description,left(body,CASE WHEN kind='note' THEN 6000 ELSE 512 END) AS body,
       (kind='note' AND status='ready' AND coalesce(length(body),0)<=6000) AS complete_note,url,source_url,origin,status,created_at,starred AS favorite,format,
       version_number,version_count::int,
       to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     FROM saved
     WHERE ($2='all' OR ($2='favorites' AND starred) OR ($2='note' AND kind='note')
       OR ($2='image' AND (kind='image' OR (kind='file' AND format IN ('png','jpg','jpeg','webp'))))
       OR ($2='file' AND (kind='pdf' OR (kind='file' AND coalesce(format,'') NOT IN ('gb','gbc'))))
       OR ($2='chromatic' AND kind='file' AND format IN ('gb','gbc')))
       AND found AND ($7::uuid[] IS NOT NULL OR position=1)
       AND ($4::timestamptz IS NULL OR created_at<$4 OR (created_at=$4 AND (id,kind)>($5::uuid,$6::text)))
       AND ($7::uuid[] IS NULL OR id=ANY($7))
     ORDER BY created_at DESC,id,kind LIMIT $8`,
    [
      profileId,
      kind,
      terms,
      before?.at ?? null,
      before?.id ?? null,
      before?.kind ?? null,
      ids ?? null,
      limit + 1,
    ],
  );
  const last = rows[limit - 1];
  return {
    version,
    items: rows.slice(0, limit).map(({ cursor_at, ...item }) => item),
    next: rows.length > limit && last ? { at: last.cursor_at, id: last.id, kind: last.kind } : null,
  };
}

export type SavedPage = Awaited<ReturnType<typeof readSavedItems>>;

export async function updateSavedFavorite(
  profile: string,
  userId: string,
  id: string,
  file: boolean,
  value: boolean,
) {
  await transaction(async (client) => {
    await lockProfile(client, userId, profile);
    const result = file
      ? await client.query(
          `UPDATE chat_files f SET favorite=$3 FROM turns t, conversations c, profiles p
          WHERE f.id=$2 AND f.profile_id=$1 AND f.output AND NOT f.hidden_from_saved
          AND t.id=f.turn_id AND t.profile_id=$1 AND t.status='complete' AND t.reply_withdrawn_at IS NULL
          AND c.id=t.conversation_id AND c.profile_id=$1 AND c.project_title IS NOT NULL
          AND p.id=$1 AND (p.conversation_mode<>'managed' OR f.family_preview_approved)`,
          [profile, id, value],
        )
      : await client.query(
          "UPDATE family_items SET favorite=$3 WHERE profile_id=$1 AND id=$2 AND status<>'deleting'",
          [profile, id, value],
        );
    if (!result.rowCount) throw new Error("Saved item unavailable.");
    // A favorite follows its creation, including a move between a project
    // PDF and a direct edit. An explicit unstar clears earlier stars too.
    if (!value) {
      const siblings = `SELECT v.ref FROM saved_versions v JOIN saved_versions target
        ON target.profile_id=v.profile_id AND v.series=target.series
        WHERE target.profile_id=$1 AND target.ref=$2`;
      const args = [profile, (file ? "file:" : "media:") + id];
      await client.query(
        `UPDATE chat_files SET favorite=false WHERE profile_id=$1 AND favorite AND output
        AND NOT hidden_from_saved AND 'file:'||id IN (${siblings})`,
        args,
      );
      await client.query(
        `UPDATE family_items SET favorite=false WHERE profile_id=$1 AND favorite
        AND 'media:'||id IN (${siblings})`,
        args,
      );
    }
  });
}

export async function readSavedNote(profileId: string, userId: string, id: string) {
  const { rows } = await scopedDb(profileId, userId).query<Pick<SavedItem, "title" | "description" | "body">>(
    "SELECT title,description,body FROM family_items WHERE profile_id=$1 AND id=$2 AND kind='note' AND status='ready'",
    [profileId, id],
  );
  return rows[0];
}

export function profileToolAvailability(status: Installation = installation()) {
  return {
    search: status.web.ready,
    weather: status.weather.ready,
    location: status.location.ready,
    images: status.images.ready,
    webImages: status.webImages.ready,
    notes: status.notes.ready,
    pdf: status.storage.ready && status.review.ready,
  };
}
