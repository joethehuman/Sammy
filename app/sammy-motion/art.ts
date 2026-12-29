// Only the eye and mouth rectangles need animation frames. The entire body,
// including the fins, comes from the same PNG used for the static fallback.
const face = { x: 74, y: 43, width: 59, height: 31, count: 10 };
const jaw = { x: 86, y: 79, width: 40, height: 21, count: 6 };
const jawStart = face.count * face.height;
export const expressionSize = { width: face.width, height: jawStart + jaw.height * jaw.count };
export const spriteSize = 144;
export const canvasSize = 184;

export type Sprite = ReturnType<typeof sprite>;

export function sprite(image: Uint32Array, sheet: Uint32Array) {
  // The PNGs retain RGB under transparent pixels. Use one zero value for
  // transparent texels so masks work the same with any image decoder.
  const base = image.map((pixel) => (pixel >>> 24 ? pixel : 0));
  const texture = base.slice();
  let lastFace = 5,
    lastJaw = 0;

  function apply(region: typeof face, row: number) {
    for (let y = 0; y < region.height; y++) {
      const dest = (y + region.y) * spriteSize + region.x;
      const source = (y + row) * expressionSize.width;
      if (row < 0) texture.set(base.subarray(dest, dest + region.width), dest);
      else texture.set(sheet.subarray(source, source + region.width), dest);
    }
  }

  return {
    base,
    paint({ faceFrame, jawFrame }: { faceFrame: number; jawFrame: number }) {
      if (lastFace !== faceFrame) apply(face, faceFrame * face.height);
      if (lastJaw !== jawFrame) apply(jaw, jawFrame ? jawStart + (jawFrame - 1) * jaw.height : -1);
      lastFace = faceFrame;
      lastJaw = jawFrame;
      return texture;
    },
  };
}
