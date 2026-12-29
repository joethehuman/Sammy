"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useLocalFileUrl } from "./use-local-file-url";
import type { Artifact } from "./artifact-preview";

export function TilePixels({ image }: { image: HTMLImageElement }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // srcset may report density-corrected dimensions. Preserve the selected tile's pixels.
  const scale =
    image.srcset && image.naturalWidth && image.naturalHeight
      ? (new URL(image.currentSrc, image.baseURI).searchParams.get("size") === "large" ? 720 : 360) /
        Math.max(image.naturalWidth, image.naturalHeight)
      : 1;
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  useLayoutEffect(() => {
    canvas.current?.getContext("2d")?.drawImage(image, 0, 0, width, height);
  }, [image, width, height]);
  return <canvas ref={canvas} aria-hidden width={width} height={height} />;
}

export function ReaderImage({ artifact }: { artifact: Artifact }) {
  // An optimistic message can be replaced while the reader is open.
  const localUrl = useLocalFileUrl(artifact.localImage);
  const original = artifact.localImage ? localUrl : artifact.href;
  const frame = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions] = useState(
    () =>
      artifact.tileImage && {
        width: artifact.tileImage.naturalWidth,
        height: artifact.tileImage.naturalHeight,
      },
  );
  const [needsOriginal, setNeedsOriginal] = useState(!artifact.thumbnailHref);
  const [previewReady, setPreviewReady] = useState(false);
  const [originalReady, setOriginalReady] = useState(false);
  const [originalFailed, setOriginalFailed] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || !dimensions || needsOriginal) return;
    const viewport = window.visualViewport;
    function measure() {
      if (!element || !dimensions) return;
      const scale = Math.min(element.clientWidth / dimensions.width, element.clientHeight / dimensions.height);
      const pixels =
        Math.max(dimensions.width, dimensions.height) *
        scale *
        window.devicePixelRatio *
        (viewport?.scale ?? 1);
      if (pixels > 720) setNeedsOriginal(true);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    viewport?.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", measure);
    };
  }, [dimensions, needsOriginal]);

  const tile = artifact.tileImage;
  const large = artifact.thumbnailHref && artifact.thumbnailHref + "&size=large";
  const hasLargeTile = tile && large && tile.currentSrc === new URL(large, tile.baseURI).href;
  const showPreview =
    large && !previewFailed && !hasLargeTile && (!needsOriginal || !tile || previewReady || originalFailed);
  const visible = originalReady || previewReady || Boolean(tile);
  const failed = originalFailed && !visible && (!large || previewFailed);

  return (
    <div ref={frame} className="reader-image-frame" role="group" aria-label={artifact.title}>
      {tile && !originalReady && !previewReady && <TilePixels image={tile} />}
      {showPreview && !originalReady && (
        <img
          className="artifact-image"
          src={large}
          alt={artifact.title}
          fetchPriority="high"
          style={{ opacity: previewReady ? 1 : 0 }}
          onLoad={(event) => {
            const image = event.currentTarget;
            setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
            setPreviewReady(true);
          }}
          onError={() => {
            setPreviewFailed(true);
            setNeedsOriginal(true);
          }}
        />
      )}
      {needsOriginal && original && !originalFailed && (
        <img
          className="artifact-image"
          src={original}
          alt={artifact.title}
          fetchPriority="high"
          style={{ opacity: originalReady ? 1 : 0 }}
          onError={() => setOriginalFailed(true)}
          onLoad={(event) => {
            void event.currentTarget.decode().then(
              () => setOriginalReady(true),
              () => setOriginalFailed(true),
            );
          }}
        />
      )}
      {!visible && (
        <p className={failed ? "artifact-status" : "sr-only"} role="status">
          {failed ? "This image couldn’t be displayed." : "Loading image…"}
        </p>
      )}
    </div>
  );
}
