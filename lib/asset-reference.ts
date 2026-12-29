export type AssetRef = `media:${string}` | `file:${string}`;
export type AssetKind = "image" | "pdf" | "game" | "file" | "note" | "link";
export type VersionedAssetKind = Extract<AssetKind, "image" | "pdf">;
export type AssetSelection = { ref: AssetRef; title: string };

export function hasAssetVersions(kind: AssetKind) {
  return kind !== "link";
}

export function isEditableMedia(kind: AssetKind): kind is VersionedAssetKind {
  return kind === "image" || kind === "pdf";
}

export function isAssetRef(value: unknown): value is AssetRef {
  return typeof value === "string" && /^(media|file):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}
