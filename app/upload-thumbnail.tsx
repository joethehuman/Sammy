"use client";

import { FileText, X } from "lucide-react";
import { useState } from "react";
import { isImageFilename } from "../lib/workspace-files";
import type { Artifact, OpenArtifact } from "./artifact-preview";
import { useLocalFileUrl } from "./use-local-file-url";
import { FilePreview } from "./file-preview";

export function UploadThumbnail({
  name,
  format,
  thumbnail,
  imageHref,
  reference,
  file,
  onOpen,
}: {
  name: string;
  format: string;
  thumbnail?: string;
  imageHref?: string;
  reference?: Artifact["reference"];
  file?: File;
  onOpen: OpenArtifact;
}) {
  const image = isImageFilename("." + format);
  const [failed, setFailed] = useState<string>();
  const url = useLocalFileUrl(file) ?? thumbnail;
  if (image && url && failed !== url) {
    return (
      <button
        type="button"
        className="upload-photo-trigger"
        aria-label={`Open full image, ${name}`}
        onClick={(event) =>
          onOpen(
            {
              kind: "image",
              title: name,
              filename: file?.name ?? name,
              href: imageHref ?? url,
              reference,
              localImage: file,
              download: "",
            },
            event.currentTarget,
          )
        }
      >
        <img
          className="upload-photo"
          src={url}
          alt=""
          loading={file ? "eager" : "lazy"}
          onError={() => setFailed(url)}
        />
      </button>
    );
  }
  return (
    <span className="upload-document">
      {!image && url ? (
        <span className="upload-page">
          <FilePreview
            filename={name.toLowerCase().endsWith("." + format) ? name : name + "." + format}
            href={url}
            thumbnail={file ? undefined : thumbnail}
          />
        </span>
      ) : (
        <FileText aria-hidden size={22} />
      )}
      <span className="upload-details">
        <strong title={name}>{name}</strong>
        <small>
          {format.toUpperCase()}
          {file && ` · ${Math.max(1, Math.ceil(file.size / 1024))} KB`}
        </small>
      </span>
    </span>
  );
}

export function LocalUploads({
  files,
  managed,
  onOpen,
  onRemove,
}: {
  files: File[];
  managed: boolean;
  onOpen: OpenArtifact;
  onRemove?: (index: number) => void;
}) {
  if (!files.length) return null;
  return (
    <ul className="upload-list" aria-label="Attachments">
      {files.map((file, index) => {
        const format = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
        const name = managed && !onRemove ? `Attachment ${index + 1}` : file.name;
        return (
          <li key={index + "-" + file.name}>
            <UploadThumbnail file={file} onOpen={onOpen} name={name} format={format} />
            {onRemove && (
              <button
                type="button"
                className="remove-upload"
                aria-label={`Remove ${name}`}
                onClick={() => onRemove(index)}
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
