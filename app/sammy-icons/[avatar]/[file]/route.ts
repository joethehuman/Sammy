import path from "node:path";
import sharp from "sharp";
import { avatarPresets } from "../../../../lib/voice-presets";

const sizes = [192, 512];
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return avatarPresets.flatMap(({ id }) => sizes.map((size) => ({ avatar: id, file: `${size}.png` })));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ avatar: string; file: string }> },
) {
  const { avatar, file } = await params;
  const size = sizes.find((value) => file === `${value}.png`);
  if (!size || !avatarPresets.some(({ id }) => id === avatar)) return new Response(null, { status: 404 });
  const png = await sharp(path.join(process.cwd(), "public", "avatars", `${avatar}.png`))
    .flatten({ background: "#b9e4ff" })
    .resize(size, size, { kernel: "nearest" })
    .png()
    .toBuffer();
  return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png" } });
}
