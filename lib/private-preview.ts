import { renderPdfThumbnail } from "./project-pdf";
import { rasterPreview } from "./workspace-image";

export type PrivatePreview = { small: Buffer; large: Buffer };

export async function privatePreview(
  source: Buffer,
  format: "image" | "pdf" | "pdf-page",
): Promise<PrivatePreview> {
  const large =
    format === "pdf"
      ? await renderPdfThumbnail(source, 1200)
      : await rasterPreview(source, format === "pdf-page" ? 1200 : 720);
  const small = await rasterPreview(large, 360);
  return { small, large };
}

// Old rows are populated on first access. Limit concurrent legacy rasterizers
// across routes so a gallery cannot exhaust native memory.
let active = 0;
const waiting: Array<() => void> = [];
export async function legacyPreview<T>(work: () => Promise<T>) {
  if (active >= 2) {
    if (waiting.length >= 32) throw new Error("Preview renderer is busy");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else active++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
