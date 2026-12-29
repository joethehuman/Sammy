"use client";

import { preload } from "react-dom";
import { memo } from "react";
import { usePrepareReader } from "./use-prepare-reader";
import { FileText, Globe, ImageIcon, NotebookPen } from "lucide-react";
import { AssetMenu } from "./asset-menu";
import { FilePreview } from "./file-preview";
import {
  GameThumbnail,
  ArtifactFileIcon,
  projectFileTitle,
  noteArtifact,
  type OpenArtifact,
  chatFileArtifact,
  savedMediaArtifact,
} from "./artifact-preview";
import type { SavedItem } from "../lib/family-content";
function linkHost(url: string | null) {
  try {
    return url ? new URL(url).hostname.replace(/^www\./i, "") : "";
  } catch {
    return "";
  }
}

function ItemPreview({ item, media }: { item: SavedItem; media: string }) {
  if ((item.kind === "image" || item.kind === "pdf") && item.status !== "ready") {
    const image = item.kind === "image";
    const Icon = image ? ImageIcon : FileText;
    const kind = image ? "image" : "PDF";
    const failure = image ? "The image couldn’t be saved." : "The PDF couldn’t be created.";
    const status = item.status === "pending" ? `Preparing ${kind}…` : failure;
    return (
      <span className="saved-preview saved-placeholder" role="status">
        <Icon aria-hidden="true" />
        {status}
      </span>
    );
  }
  if (item.kind === "pdf" || item.kind === "file") {
    const savedPdf = item.kind === "pdf";
    const file = chatFileArtifact(item.title, media, savedPdf ? "pdf" : item.format);
    if (file.kind === "game") return <GameThumbnail src={file.thumbnailHref} />;
    return (
      <FilePreview
        filename={file.filename}
        href={savedPdf ? media + "?download=1" : media}
        thumbnail={savedPdf ? media + "?view=thumbnail" : file.thumbnailHref}
      />
    );
  }
  if (item.kind === "image") {
    return (
      <span className="saved-preview">
        <img
          loading="lazy"
          src={media + "?view=thumbnail"}
          srcSet={media + "?view=thumbnail 360w, " + media + "?view=thumbnail&size=large 720w"}
          sizes="auto, 280px"
          alt=""
        />
      </span>
    );
  }
  if (item.kind === "link") {
    return (
      <span className="saved-preview saved-link-preview">
        <span className="saved-bookmark">
          <Globe aria-hidden="true" />
          <strong>{linkHost(item.url) || item.title}</strong>
          {item.description && <span className="saved-excerpt">{item.description}</span>}
        </span>
      </span>
    );
  }
  return (
    <span className="saved-preview" data-paper={item.kind}>
      <span className="saved-paper" aria-hidden="true">
        <NotebookPen aria-hidden="true" />
        <span className="saved-paper-title">{item.title}</span>
        <span className="saved-excerpt">{item.body?.slice(0, 512) || item.description}</span>
      </span>
    </span>
  );
}

export const SavedItemCard = memo(function SavedItemCard({
  item,
  profile,
  onOpen,
  selected,
  list,
  date,
}: {
  item: SavedItem;
  profile: string;
  onOpen: OpenArtifact;
  selected?: boolean;
  list: boolean;
  date: string;
}) {
  const media =
    item.kind === "file" ? `/api/chat-files/${item.id}?profile=${profile}` : `/api/media/${profile}/${item.id}`;
  const imageReady = item.kind === "image" && item.status === "ready";
  const pdfReady = item.kind === "pdf" && item.status === "ready";
  const file =
    item.kind === "file" ? chatFileArtifact(item.title, media, item.format, { id: item.id, profile }) : null;
  // Project files carry their reviewed project title in the description field.
  const title = file ? projectFileTitle(file.filename, item.description) : item.title;
  const kind = file?.kind ?? item.kind;
  const label =
    kind === "image"
      ? item.origin === "web"
        ? "Web image"
        : "Image"
      : kind === "link"
        ? linkHost(item.url) || "Link"
        : kind === "pdf"
          ? "PDF"
          : kind === "game"
            ? "Game Boy game"
            : kind === "note"
              ? "Note"
              : item.format?.toUpperCase() || "File";

  const preview = (
    <>
      {list ? (
        <span className="saved-type-icon" data-kind={kind}>
          <ArtifactFileIcon kind={kind} />
        </span>
      ) : (
        <ItemPreview item={item} media={media} />
      )}
      <span className="saved-caption">
        <span className="saved-title" title={title}>
          {title}
        </span>
        <span className="saved-meta">
          <span>{label}</span>
          {item.version_number && item.version_number > 1 ? <span>· v{item.version_number}</span> : null}
          <span aria-hidden>·</span>
          <time dateTime={new Date(item.created_at).toISOString()}>{date}</time>
        </span>
        {list && item.status !== "ready" && (
          <span className="saved-meta" role="status">
            {item.status === "pending" ? "Preparing…" : "Unavailable"}
          </span>
        )}
      </span>
    </>
  );
  const destination = item.kind === "link" ? item.url : null;
  const artifact =
    imageReady || pdfReady
      ? savedMediaArtifact(profile, item, imageReady ? "image" : "pdf")
      : file
        ? { ...file, title, saved: { profile, item } }
        : item.kind === "note"
          ? {
              ...noteArtifact(profile, item),
              initialNote: item.complete_note ? item : undefined,
              noteExcerpt: item.complete_note ? undefined : item,
            }
          : null;

  const prepare = usePrepareReader(artifact, item);
  function prepareReader() {
    if (artifact?.thumbnailHref && (artifact.kind === "pdf" || list)) {
      preload(artifact.thumbnailHref + "&size=large", { as: "image", fetchPriority: "high" });
    }
    return prepare();
  }

  return (
    <li className="saved-card" data-saved-key={item.kind + ":" + item.id}>
      {artifact ? (
        <button
          type="button"
          className="saved-primary"
          aria-label={`Open ${title}`}
          aria-pressed={Boolean(selected)}
          onFocus={prepareReader}
          onPointerEnter={prepareReader}
          onPointerDown={prepareReader}
          onClick={(event) => {
            onOpen({ ...artifact, preparedNote: prepareReader() }, event.currentTarget);
          }}
        >
          {preview}
        </button>
      ) : destination ? (
        <a
          className="saved-primary"
          href={destination}
          target="_blank"
          rel="noreferrer"
          aria-label={item.title}
        >
          {preview}
        </a>
      ) : (
        <div className="saved-primary">{preview}</div>
      )}
      <AssetMenu item={item} profile={profile} asset={artifact} title={title} />
    </li>
  );
});
