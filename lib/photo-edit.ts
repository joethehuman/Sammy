import sharp from "sharp";
import { AssetEditError, type PhotoOperation } from "./asset-operations";
import { inference } from "./family-inference";
import { householdModel } from "./household-models";
import { workspaceLimit } from "./workspace-files";

const pixels = 32_000_000;

function photo(source: Buffer) {
  return sharp(source, { limitInputPixels: pixels, failOn: "error", animated: false });
}

export async function photoSize(source: Buffer) {
  const { width, height, pages, format, orientation } = await photo(source).metadata();
  if (
    !width ||
    !height ||
    width * height > pixels ||
    (pages ?? 1) !== 1 ||
    !["png", "jpeg", "webp"].includes(format ?? "")
  )
    throw new AssetEditError("Choose a single PNG, JPEG, or WebP photo.");
  return orientation && orientation >= 5 ? { width: height, height: width } : { width, height };
}

export function visualPreview(source: Buffer) {
  return photo(source)
    .autoOrient()
    .resize({ width: 720, height: 720, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer();
}

function xml(text: string) {
  return text.replace(
    /[<>&"']/gu,
    (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!,
  );
}

export async function transformPhoto(source: Buffer, operation: Exclude<PhotoOperation, { type: "generate" }>) {
  const { width, height } = await photoSize(source);
  const image = photo(source).autoOrient();
  switch (operation.type) {
    case "crop": {
      const { left, top, width: cropWidth, height: cropHeight } = operation;
      if (left + cropWidth > width || top + cropHeight > height)
        throw new AssetEditError("That crop falls outside the photo.");
      image.extract({ left, top, width: cropWidth, height: cropHeight });
      break;
    }
    case "rotate":
      image.rotate(operation.degrees, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
      break;
    case "resize":
      image.resize(operation.width, operation.height, { fit: "inside" });
      break;
    case "label": {
      const { left, top, size, text, color } = operation;
      if (left >= width || top >= height) throw new AssetEditError("That label falls outside the photo.");
      const label = await sharp({
        text: {
          text: `<span foreground="${color}">${xml(text)}</span>`,
          font: `sans ${size}`,
          dpi: 72,
          rgba: true,
        },
      })
        .png()
        .toBuffer({ resolveWithObject: true });
      if (label.info.width + left > width || label.info.height + top > height)
        throw new AssetEditError("That label doesn’t fit at the requested size.");
      image.composite([{ input: label.data, left, top }]);
      break;
    }
  }
  const result = await image.webp({ lossless: true }).toBuffer();
  if (result.length > workspaceLimit)
    throw new AssetEditError("The edited photo is too large to save. Try a smaller size.");
  return result;
}

export async function generatePhotoEdit(
  profile: string,
  turnId: string,
  original: Buffer,
  prompt: string,
  signal: AbortSignal,
) {
  const { width, height } = await photoSize(original);
  const model = await householdModel(profile, "imageEdit", undefined, turnId);
  const ratio = width / height;
  const size = ratio >= 1.25 ? "1536x1024" : ratio <= 0.8 ? "1024x1536" : "1024x1024";
  // Normalize orientation and remove camera metadata before sending the exact image content.
  const png = await photo(original).autoOrient().png().toBuffer();
  const source =
    png.length <= 14_000_000 ? png : await photo(original).autoOrient().webp({ quality: 96 }).toBuffer();
  if (source.length > 14_000_000) throw new AssetEditError("The source photo is too large for the editor.");
  const payload = await inference(
    "images/edits",
    {
      model,
      images: [
        {
          image_url: "data:image/" + (source === png ? "png" : "webp") + ";base64," + source.toString("base64"),
        },
      ],
      prompt:
        "Edit the supplied image. Preserve the identity, layout, text, and other details wherever the request does not change them. " +
        prompt,
      size,
      quality: "high",
      n: 1,
      output_format: "webp",
    },
    20_000_000,
    185_000,
    profile,
    signal,
  );
  const encoded = payload?.data?.[0]?.b64_json;
  if (typeof encoded !== "string") throw new AssetEditError("The photo editor didn’t return a usable image.");
  const decoded = Buffer.from(encoded, "base64");
  await photoSize(decoded);
  const content = await photo(decoded).autoOrient().webp({ quality: 96 }).toBuffer();
  if (content.length > workspaceLimit) throw new AssetEditError("The edited photo is too large to save.");
  return content;
}
