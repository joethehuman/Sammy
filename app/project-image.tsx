"use client";

import { Expand } from "lucide-react";
import { useState } from "react";

export function ProjectImage({ thumbnail }: { thumbnail: string }) {
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  return (
    <span className="project-image-thumbnail">
      {thumbnailFailed ? (
        <span className="project-image-error">Preview image unavailable</span>
      ) : (
        <img
          src={thumbnail}
          loading="lazy"
          decoding="async"
          alt=""
          ref={(image) => {
            if (image?.complete && !image.naturalWidth) setThumbnailFailed(true);
          }}
          onError={() => setThumbnailFailed(true)}
        />
      )}
      <span className="project-image-expand" aria-hidden="true">
        <Expand size={16} />
      </span>
    </span>
  );
}
