import sharp from "sharp";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export function isPng(bytes: Buffer) {
  return bytes.subarray(0, pngSignature.length).equals(pngSignature);
}

export async function rasterPreview(bytes: Buffer, edge: number | null = 1000) {
  const isRaster =
    isPng(bytes) ||
    bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
  if (!isRaster) throw new Error("Unsupported image input");
  const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" }).rotate();
  if (edge !== null) image.resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
  return image.flatten({ background: "white" }).jpeg().toBuffer();
}

export async function printableReviewImages(bytes: Buffer): Promise<Buffer[]> {
  const page = sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" }).autoOrient();
  const {
    format,
    autoOrient: { width, height },
  } = await page.metadata();
  if (!["png", "jpeg", "webp"].includes(format)) throw new Error("Unsupported image input");
  const portrait = height >= width;
  const axis = portrait ? height : width;
  // The overlapping middle keeps lines and layout boundaries intact in a tile.
  const span = Math.ceil(axis * 0.6);
  const regions = [0, axis - span].map((offset) => ({
    top: portrait ? offset : 0,
    left: portrait ? 0 : offset,
    width: portrait ? width : span,
    height: portrait ? span : height,
  }));

  async function encode(view: ReturnType<typeof sharp>) {
    for (const [edge, quality] of [
      [1400, 86],
      [1200, 76],
      [950, 62],
    ]) {
      const image = await view
        .clone()
        .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" })
        .jpeg({ quality, chromaSubsampling: "4:4:4" })
        .toBuffer();
      if (image.length <= 512 * 1024) return image;
    }
    throw new Error("Printable review image exceeds the size limit");
  }

  return Promise.all([encode(page), ...regions.map((region) => encode(page.clone().extract(region)))]);
}
