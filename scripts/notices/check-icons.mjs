// Read-only comparison of every delivered icon pixel with the blue avatar.
// A pixel match establishes a relationship between files, not authorship.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import sharp from "sharp";

const background = 0xb9e4ffff;

async function pixels(input, size) {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [size, size, 4]);
  return (x, y) => data.readUInt32BE(4 * (y * size + x));
}

const blue = await pixels("public/avatars/reef-blue.png", 144);
const icon = await pixels("public/icon.png", 192);
const apple = await pixels("public/apple-icon.png", 180);

// The nontransparent crop of the 144px avatar is 136×104 at (7,22).
// Step from the center of the first sample to preserve nearest-neighbor ties.
function compareAvatar(read, size, width, height) {
  const left = Math.floor((size - width) / 2);
  const top = Math.floor((size - height) / 2);
  const dx = 136 / width,
    dy = 104 / height;
  let sy = dy / 2;
  for (let y = 0; y < size; y++) {
    let sx = dx / 2;
    for (let x = 0; x < size; x++) {
      let expected = background;
      if (x >= left && x < left + width && y >= top && y < top + height) {
        const color = blue(7 + Math.floor(sx), 22 + Math.floor(sy));
        if (color & 255) expected = color;
        sx += dx;
      }
      assert.equal(read(x, y), expected, `${size}px icon at (${x},${y})`);
    }
    if (y >= top && y < top + height) sy += dy;
  }
}

compareAvatar(icon, 192, 171, 131);
compareAvatar(apple, 180, 160, 122);

// The favicon matches a separable Lanczos-3 reduction of the 192px icon.
// Coefficients have 22 fractional bits. Round and clamp after each axis.
function weights(size, index) {
  const ratio = 192 / size;
  const center = (index + 0.5) * ratio;
  const sinc = (x) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  const taps = [];
  let total = 0;
  for (let i = 0; i < 192; i++) {
    const distance = (i + 0.5 - center) / ratio;
    if (Math.abs(distance) >= 3) continue;
    const weight = sinc(distance) * sinc(distance / 3);
    taps.push([i, weight]);
    total += weight;
  }
  return taps.map(([i, w]) => [i, Math.round((w / total) * 2 ** 22) / 2 ** 22]);
}

function sample(taps, value) {
  let sum = 0;
  for (const [i, weight] of taps) sum += value(i) * weight;
  return Math.min(255, Math.max(0, Math.round(sum)));
}

const favicon = await readFile("public/favicon.ico");
assert.deepEqual([favicon.readUInt16LE(0), favicon.readUInt16LE(2), favicon.readUInt16LE(4)], [0, 1, 3]);
for (const [index, size] of [16, 32, 48].entries()) {
  const entry = 6 + 16 * index;
  assert.deepEqual([favicon[entry], favicon[entry + 1]], [size, size]);
  const length = favicon.readUInt32LE(entry + 8);
  const start = favicon.readUInt32LE(entry + 12);
  const read = await pixels(favicon.subarray(start, start + length), size);
  const taps = Array.from({ length: size }, (_, i) => weights(size, i));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pixel = read(x, y);
      assert.equal(pixel & 255, 255);
      for (const shift of [24, 16, 8]) {
        const expected = sample(taps[y], (v) => sample(taps[x], (u) => (icon(u, v) >>> shift) & 255));
        assert.equal((pixel >>> shift) & 255, expected, `${size}px favicon at (${x},${y})`);
      }
    }
  }
}
console.log("All five icon sizes match the blue avatar and sky background.");
