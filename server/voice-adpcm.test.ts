import assert from "node:assert/strict";
import test from "node:test";
import { decodeVoiceBlock, encodeVoiceBlock } from "./voice-adpcm";

function pcm(samples: number[]) {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
  return bytes;
}

test("independent IMA reference block preserves packet boundaries and predictor", () => {
  // IMA reference codes from audioop.lin2adpcm, reordered low-nibble first.
  const source = [1000, 1100, -4000, 32767, -32768, 135, 135];
  const expected = [1000, 1092, 911, 1302, 461, 101, 210];
  for (const [count, hex] of [
    [7, "e8031c00f3f709"],
    [6, "e8031c01f3f709"],
    [1, "e8030000"],
  ] as const) {
    const encoded = encodeVoiceBlock(pcm(source.slice(0, count)));
    assert.equal(encoded.toString("hex"), hex);
    assert.deepEqual(decodeVoiceBlock(encoded), pcm(expected.slice(0, count)));
  }
  for (const samples of [2, 319, 960, 2048]) {
    const silence = Buffer.alloc(samples * 2);
    assert.deepEqual(decodeVoiceBlock(encodeVoiceBlock(silence)), silence);
  }
});

test("malformed or oversized IMA frames cannot expand beyond the PCM input limit", () => {
  for (const bad of [
    Buffer.alloc(3),
    Buffer.from([0, 0, 89, 0]),
    Buffer.from([0, 0, 0, 1]),
    Buffer.from([0, 0, 0, 2]),
    Buffer.alloc(1028),
    Buffer.alloc(1029),
  ])
    assert.equal(decodeVoiceBlock(bad), undefined);
});
