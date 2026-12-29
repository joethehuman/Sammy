import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { checkpointSources } from "./project-checkpoint";

test("bounded source previews include binary metadata and reject compressed archives", () => {
  const entries = { "notes.md": strToU8("a".repeat(4500)), "photo.png": new Uint8Array(20) };
  const sources = checkpointSources(Buffer.from(zipSync(entries, { level: 0 })));
  assert.equal(sources[0].excerpt?.length, 3000);
  assert.deepEqual(sources[1], { path: "photo.png", bytes: 20 });
  assert.throws(() => checkpointSources(Buffer.from(zipSync(entries, { level: 5 }))));
});
