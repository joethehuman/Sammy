"use client";

import { useEffect, useRef, useState } from "react";
import { ImagePlus } from "lucide-react";
import { Button, buttonVariants } from "../components/ui/button";
import { centeredCrop, pictureCrop } from "../lib/profile-picture-crop";
import { ProfilePicture } from "./profile-picture";

export function ProfilePhotoField({
  profile,
  file,
  onFile,
}: {
  profile: { id: string; name: string; color: string; picture_version: string | null };
  file: File | null;
  onFile: (file: File | null) => void;
}) {
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{ url: string; width: number; height: number } | null>(null);
  const [crop, setCrop] = useState(centeredCrop);
  const drag = useRef<{ x: number; y: number; start: typeof crop } | null>(null);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (img.naturalWidth * img.naturalHeight > 40_000_000) {
        setError("Choose a picture with 40 megapixels or fewer.");
        onFile(null);
        return;
      }
      setPreview({ url, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      setError("This picture couldn’t be opened. Choose another image.");
      onFile(null);
    };
    img.src = url;
    return () => {
      img.onload = null;
      img.onerror = null;
      URL.revokeObjectURL(url);
    };
  }, [file, onFile]);

  function select(next?: File) {
    if (!next) return;
    if (
      !["image/jpeg", "image/png", "image/webp"].includes(next.type) ||
      !next.size ||
      next.size > 6 * 1024 * 1024
    ) {
      setError("Choose a JPEG, PNG, or WebP picture up to 6 MB.");
      return;
    }
    setError("");
    setPreview(null);
    setCrop(centeredCrop);
    setRemoved(false);
    onFile(next);
  }

  const rect = preview && pictureCrop(preview.width, preview.height, crop);
  return (
    <fieldset
      className="photo-field"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        select(event.dataTransfer.files[0]);
      }}
    >
      <legend>Profile picture</legend>
      <div className="photo-tools">
        {(!preview || !rect) && (
          <ProfilePicture {...profile} version={removed ? null : profile.picture_version} size={72} />
        )}
        {preview && rect && (
          <div
            className="photo-crop"
            aria-label="Cropped profile picture preview"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { x: event.clientX, y: event.clientY, start: crop };
            }}
            onLostPointerCapture={() => {
              drag.current = null;
            }}
            onPointerMove={(event) => {
              if (!drag.current) return;
              const { x, y, start } = drag.current;
              const scale = rect.width / event.currentTarget.clientWidth;
              const position = (origin: number, delta: number, travel: number) =>
                travel ? Math.min(100, Math.max(0, origin - (100 * delta * scale) / travel)) : 50;
              setCrop({
                ...start,
                x: position(start.x, event.clientX - x, preview.width - rect.width),
                y: position(start.y, event.clientY - y, preview.height - rect.height),
              });
            }}
          >
            <img
              src={preview.url}
              decoding="async"
              draggable={false}
              alt="Selected crop"
              style={{
                width: `${(100 * preview.width) / rect.width}%`,
                height: `${(100 * preview.height) / rect.height}%`,
                left: `${(-100 * rect.left) / rect.width}%`,
                top: `${(-100 * rect.top) / rect.height}%`,
              }}
            />
          </div>
        )}
        <div className="photo-choices">
          <div className="photo-buttons">
            <span className={buttonVariants({ variant: "outline", className: "file-trigger" })}>
              <ImagePlus aria-hidden />
              Choose image
              <input
                type="file"
                aria-label="Choose image"
                accept="image/jpeg,image/png,image/webp"
                onChange={(event) => {
                  select(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
            </span>
            {file ? (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setPreview(null);
                  onFile(null);
                  setError("");
                }}
              >
                Cancel picture change
              </Button>
            ) : (
              profile.picture_version && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setRemoved(!removed);
                    setError("");
                  }}
                >
                  {removed ? "Undo removal" : "Remove picture"}
                </Button>
              )
            )}
          </div>
          <small>
            {removed
              ? "Your picture will be removed when you save."
              : "Or drop a JPEG, PNG, or WebP here. Up to 6 MB."}
          </small>
        </div>
      </div>
      {file && !preview && <small role="status">Opening picture…</small>}
      {preview && rect && (
        <div className="crop-controls">
          <small>Drag the picture or use the sliders to frame your face.</small>
          <label>
            Zoom
            <input
              type="range"
              min="1"
              max="3"
              step=".05"
              value={crop.zoom}
              aria-valuetext={`${Math.round(crop.zoom * 100)} percent`}
              onChange={(event) => setCrop({ ...crop, zoom: Number(event.target.value) })}
            />
          </label>
          <label>
            Horizontal position
            <input
              type="range"
              min="0"
              max="100"
              step="any"
              value={crop.x}
              disabled={rect.width === preview.width}
              onChange={(event) => setCrop({ ...crop, x: Number(event.target.value) })}
            />
          </label>
          <label>
            Vertical position
            <input
              type="range"
              min="0"
              max="100"
              step="any"
              value={crop.y}
              disabled={rect.height === preview.height}
              onChange={(event) => setCrop({ ...crop, y: Number(event.target.value) })}
            />
          </label>
          <input type="hidden" name="cropX" value={crop.x} />
          <input type="hidden" name="cropY" value={crop.y} />
          <input type="hidden" name="cropZoom" value={crop.zoom} />
        </div>
      )}
      {removed && <input type="hidden" name="removePicture" value="yes" />}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
