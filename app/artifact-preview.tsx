"use client";

import { useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { CodeReader, CopyCode, languageLabel, sectionName } from "./project-code-block";
import { CodeXml, FileText, Gamepad2, ImageIcon, Link, NotebookPen, Play } from "lucide-react";
import { DialogCloseButton, DialogContent, DialogTitle } from "../components/ui/dialog";
import { isGameRom, isImageFilename } from "../lib/workspace-files";
import { NativeSelect } from "../components/ui/native-select";
import type { CodeSection } from "./group-project-code";
import { usePrepareReader } from "./use-prepare-reader";
import { ReaderImage, TilePixels } from "./reader-image";
import { SavedNote } from "./saved-note";
import { FilePreview } from "./file-preview";
import dynamic from "next/dynamic";
import type { ChatAsset } from "./ask-about-asset";
import { AssetMenu } from "./asset-menu";
import type { Note } from "../lib/saved-note-request";

import type { SavedItem, SavedMenuItem } from "../lib/family-content";

const GameReader = dynamic(() => import("./game-reader").then((module) => module.GameReader));
const PdfReader = dynamic(() => import("./pdf-reader").then((module) => module.PdfReader));

export type Artifact = {
  reference?: ChatAsset;
  preparedNote?: Promise<Note | null>;
  initialNote?: Note;
  noteExcerpt?: Note;
  saved?: { profile: string; item: SavedMenuItem };
  kind: "image" | "pdf" | "file" | "note" | "game";
  title: string;
  filename: string;
  href: string;
  download: string;
  thumbnailHref?: string;
  tileImage?: HTMLImageElement;
  localImage?: File;
};

export type ReaderArtifact =
  | Artifact
  | {
      kind: "code";
      title: string;
      href: string;
      sections: CodeSection[];
      saved?: never;
      thumbnailHref?: never;
      tileImage?: never;
    };

export type OpenArtifact = (artifact: ReaderArtifact, trigger: HTMLElement) => void;

export function chatFileArtifact(
  name: string,
  download: string,
  format?: string,
  identity?: { id: string; profile: string },
): Artifact {
  const filename = format && !name.toLowerCase().endsWith("." + format) ? name + "." + format : name;
  const kind = isGameRom(filename)
    ? "game"
    : isImageFilename(filename)
      ? "image"
      : /\.pdf$/i.test(filename)
        ? "pdf"
        : "file";
  const reference: ChatAsset | undefined = identity
    ? { ref: `file:${identity.id}`, kind, profile: identity.profile, title: name }
    : undefined;
  return {
    reference,
    kind,
    title: name,
    filename,
    download,
    thumbnailHref: kind === "file" ? undefined : download + "&view=thumbnail",
    href: kind === "image" ? download + "&view=image" : download,
  };
}

export function noteArtifact(
  profile: string,
  note: { id: string; title: string; favorite: boolean },
): Artifact {
  const { id, title, favorite } = note;
  const href = "/api/saved?" + new URLSearchParams({ profile, note: id });
  return {
    reference: { ref: `media:${id}`, kind: "note", profile, title },
    kind: "note",
    title,
    filename: title + ".md",
    href,
    download: href + "&download=1",
    saved: { profile, item: { id, kind: "note", favorite } },
  };
}

export function savedMediaArtifact(
  profile: string,
  item: Pick<SavedItem, "id" | "title" | "favorite" | "source_url">,
  kind: "image" | "pdf",
): Artifact {
  const { id, title } = item;
  const media = `/api/media/${profile}/${id}`;
  const download = media + "?download=1";
  const filename = kind === "pdf" && !/\.pdf$/i.test(title) ? title + ".pdf" : title;
  return {
    reference: { ref: `media:${id}`, kind, profile, title },
    saved: { profile, item: { id, kind, favorite: item.favorite, source_url: item.source_url } },
    kind,
    title,
    filename,
    download,
    thumbnailHref: media + "?view=thumbnail",
    href: kind === "image" ? media + "?view=preview" : download,
  };
}

export function ArtifactLink({
  artifact,
  onOpen,
  children,
  ...props
}: {
  artifact: Artifact;
  onOpen: OpenArtifact;
  children: ReactNode;
} & Pick<ComponentProps<"a">, "className" | "aria-label">) {
  const prepare = usePrepareReader(artifact);
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.defaultPrevented
    )
      return;
    event.preventDefault();
    onOpen({ ...artifact, preparedNote: prepare() }, event.currentTarget);
  }
  return (
    <a
      href={artifact.href}
      target="_blank"
      rel="noreferrer"
      onFocus={prepare}
      onPointerEnter={prepare}
      onPointerDown={prepare}
      onClick={open}
      {...props}
    >
      {children}
    </a>
  );
}

export function projectFileTitle(filename: string, projectTitle?: string | null) {
  const words = filename
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return projectTitle?.trim() || (words && words[0].toUpperCase() + words.slice(1)) || "Document";
}

function PdfPreview({ artifact, onPosition }: { artifact: Artifact; onPosition: (label: string) => void }) {
  const [settled, setSettled] = useState(false);
  const [preview, setPreview] = useState<"loading" | "ready" | "failed">("loading");
  return (
    <div className="pdf-preview-stack">
      <PdfReader href={artifact.href} title={artifact.title} onSettled={setSettled} onPosition={onPosition} />
      {!settled && (
        <div className="pdf-cover pdf-viewport" aria-label={`First page of ${artifact.title}`}>
          <div className="pdf-pages">
            <figure className="pdf-page">
              {artifact.tileImage && preview !== "ready" && <TilePixels image={artifact.tileImage} />}
              {artifact.thumbnailHref && preview !== "failed" && (
                <img
                  src={artifact.thumbnailHref + "&size=large"}
                  fetchPriority="high"
                  alt={`First page of ${artifact.title}`}
                  style={{ opacity: preview === "ready" ? 1 : 0 }}
                  onLoad={() => setPreview("ready")}
                  onError={() => setPreview("failed")}
                />
              )}
            </figure>
          </div>
          {!artifact.tileImage && preview !== "ready" && (
            <p className="sr-only" role="status">
              Loading PDF…
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function GameThumbnail({ src }: { src?: string }) {
  return (
    <span className="game-thumbnail saved-preview">
      {src && (
        <img
          loading="lazy"
          src={src}
          alt=""
          onError={(e) => {
            e.currentTarget.hidden = true;
          }}
        />
      )}
      <span className="game-play-mark" aria-hidden="true">
        <Play />
      </span>
    </span>
  );
}

export function ArtifactFileIcon({ kind }: { kind: SavedItem["kind"] | "code" | "game" }) {
  const Icon = {
    game: Gamepad2,
    code: CodeXml,
    image: ImageIcon,
    link: Link,
    note: NotebookPen,
    pdf: FileText,
    file: FileText,
  }[kind];
  return <Icon className="artifact-file-icon" data-kind={kind} aria-hidden="true" />;
}

export function ReaderContents({ artifact, heading }: { artifact: ReaderArtifact; heading: ReactNode }) {
  const [index, setIndex] = useState(0);
  const [pdfPosition, setPdfPosition] = useState("");
  if (artifact.kind !== "code")
    return (
      <>
        <div className="artifact-header">
          {heading}
          {pdfPosition && <span className="pdf-position">{pdfPosition}</span>}
          <AssetMenu asset={artifact} />
        </div>
        {artifact.kind === "pdf" ? (
          <PdfPreview artifact={artifact} onPosition={setPdfPosition} />
        ) : (
          <ArtifactPreview artifact={artifact} />
        )}
      </>
    );
  const section = artifact.sections[index];
  return (
    <>
      <div className="artifact-header">
        {heading}
        <CopyCode key={index} source={section.source} />
      </div>
      <div className="project-code-content">
        {artifact.sections.length > 1 && (
          <div className="project-code-picker">
            <NativeSelect
              aria-label="Choose code file or snippet"
              value={index}
              onChange={(event) => setIndex(Number(event.target.value))}
            >
              {artifact.sections.map((file, i) => (
                <option key={i} value={i}>
                  {sectionName(file, i)}
                </option>
              ))}
            </NativeSelect>
            <span>{languageLabel(section.language)}</span>
          </div>
        )}
        <CodeReader
          key={index}
          source={section.source}
          language={section.language}
          title={section.filename || artifact.title}
        />
      </div>
    </>
  );
}

function ArtifactPreview({ artifact }: { artifact: Artifact }) {
  if (artifact.kind === "game")
    return (
      <GameReader
        key={artifact.href}
        href={artifact.href}
        title={artifact.title}
        thumbnail={artifact.thumbnailHref}
      />
    );
  if (artifact.kind === "note")
    return (
      <SavedNote
        key={artifact.href}
        href={artifact.href}
        prepared={artifact.preparedNote}
        initial={artifact.initialNote}
        excerpt={artifact.noteExcerpt}
      />
    );
  return (
    <div
      key={artifact.href}
      className="artifact-scroll"
      tabIndex={0}
      role="region"
      aria-label={`Preview of ${artifact.title}`}
    >
      {artifact.kind === "image" ? (
        <ReaderImage artifact={artifact} />
      ) : (
        <FilePreview expanded filename={artifact.filename} href={artifact.href} />
      )}
    </div>
  );
}

export function ArtifactDialog({
  artifact,
  ...props
}: {
  artifact: ReaderArtifact;
} & Pick<ComponentProps<typeof DialogContent>, "onCloseAutoFocus">) {
  return (
    <DialogContent
      data-kind={artifact.kind}
      {...props}
      className="artifact-dialog"
      showCloseButton={false}
      aria-describedby={undefined}
    >
      <ReaderContents
        key={artifact.href}
        artifact={artifact}
        heading={
          <>
            <DialogCloseButton />
            <div className="artifact-name">
              <ArtifactFileIcon kind={artifact.kind} />
              <DialogTitle title={artifact.title}>{artifact.title}</DialogTitle>
            </div>
          </>
        }
      />
    </DialogContent>
  );
}
