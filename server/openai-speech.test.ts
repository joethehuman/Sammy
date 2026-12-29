import assert from "node:assert/strict";
import test from "node:test";
import { devicePcm } from "../lib/openai-speech";

test("24 kHz speech keeps its duration, amplitude and sample boundaries on the 16 kHz device", () => {
  const frames = Buffer.alloc(48_000);
  for (let i = 0; i < 24_000; i++) frames.writeInt16LE((i % 3) * 300, i * 2);
  const pcm = devicePcm(frames);
  assert.equal(pcm.length, 32_000);
  assert.equal(pcm.readInt16LE(0), 100);
  assert.equal(pcm.readInt16LE(2), 500);
  assert.equal(pcm.readInt16LE(pcm.length - 2), 500);
  assert.equal(devicePcm(frames.subarray(0, 2)).length, 0);
  assert.equal(devicePcm(frames.subarray(0, 4)).length, 2);
});
