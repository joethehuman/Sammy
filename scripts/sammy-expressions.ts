// Regenerate after changing the handheld atlas or the web skins.
// Run from the repository root with node --import tsx scripts/sammy-expressions.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import sharp from "sharp";
import { expressionSize, spriteSize } from "../app/sammy-motion/art";
import { avatarPresets } from "../lib/voice-presets";

const check = process.argv.includes("--check");
const dir = "public/avatars/expressions";
const header = await readFile("firmware/main/sammy_regions.h", "utf8");
const atlas = await readFile("firmware/main/sammy.atlas");
const regions = new Map(
  Array.from(
    header.matchAll(/\[(\w+)\] = \{ ([0-9, ]+) \},/g),
    ([, id, values]) => [id, values.split(", ").map(Number)] as const,
  ),
);

async function pixels(file: string) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, spriteSize);
  assert.equal(info.height, spriteSize);
  return data;
}

const idle = await pixels("firmware/art/idle.png");
const speak = await pixels("firmware/art/speak.png");
const background = 0x091620;
const rgb = (data: Buffer, p: number) => (data[p + 3] ? data.readUIntBE(p, 3) : background);
if (!check) await mkdir(dir, { recursive: true });

for (const { id } of avatarPresets) {
  const web = await pixels("public/avatars/" + id + ".png");
  const block = id.replace("reef-", "AVATAR_").toUpperCase().replaceAll("-", "_");
  const [offset, length] = regions.get(block)!;
  const frames = inflateSync(atlas.subarray(offset, offset + length));

  // pack_sammy.py sorts the full web colors before quantizing to RGB565.
  // Keep those original colors so the moving regions match the web PNG exactly.
  const colors = new Set<number>();
  for (let p = 0; p < web.length; p += 4) colors.add(rgb(web, p));
  const [x, y, w, h] = regions.get("JAW")!;
  for (let j = y; j < y + h; j++)
    for (let i = x; i < x + w; i++) {
      const p = 4 * (j * spriteSize + i);
      if (idle.readUInt32LE(p) !== speak.readUInt32LE(p)) colors.add(rgb(speak, p));
    }
  const palette = [...colors].sort((a, b) => a - b);
  for (let p = 0; p < web.length; p += 4) {
    assert.equal(palette[frames[512 + p / 4]], rgb(web, p), id + " idle pixels");
  }
  const { width, height } = expressionSize;
  const output = Buffer.alloc(width * height * 4);
  let row = 0;
  for (const [name, first, count] of [
    ["FACE", 0, 10],
    ["JAW", 1, 6],
  ] as const) {
    const [, , cols, rows, available, start] = regions.get(name)!;
    assert.ok(first + count <= available && cols <= width);
    for (let j = first * rows; j < (first + count) * rows; j++, row++) {
      for (let i = 0; i < cols; i++) {
        const color = palette[frames[start + j * cols + i]];
        if (color !== background) output.writeUInt32BE(color * 256 + 255, (row * width + i) * 4);
      }
    }
  }
  assert.equal(row, height);
  const path = dir + "/" + id + ".png";
  if (check) assert.ok(output.equals(await sharp(path).ensureAlpha().raw().toBuffer()), path);
  else
    await writeFile(
      path,
      await sharp(output, { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 9 })
        .toBuffer(),
    );
}
console.log(check ? "Verified handheld expressions for every avatar." : "Updated Sammy expressions.");
