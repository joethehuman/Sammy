// The developer guide walks through this exact request. No account or providers.
import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { parsePrimaryAction } from "../../lib/primary-action";
import { assetEdit } from "../../lib/asset-edits";
import { transformPhoto } from "../../lib/photo-edit";

const request = {
  kind: "edit_photo",
  assetRef: "media:00000000-0000-4000-8000-000000000001",
  operation: { type: "rotate", degrees: 90 },
};

test("an enabled edit rotates a three-by-two tile clockwise and preserves the source", async () => {
  const parsed = parsePrimaryAction(JSON.stringify(request), ["edit_photo"]);
  assert.ok("decision" in parsed);
  const edit = assetEdit(parsed.decision);
  assert.ok(edit?.kind === "image" && edit.operation.type === "rotate");

  // Track the red channel so both the orientation and the exact pixels matter.
  const source = await sharp(Buffer.from([1, 2, 3, 4, 5, 6].flatMap((n) => [n, 0, 0])), {
    raw: { width: 3, height: 2, channels: 3 },
  })
    .png()
    .toBuffer();
  const before = Buffer.from(source);
  const rotated = await transformPhoto(source, edit.operation);
  const { data, info } = await sharp(rotated).extractChannel("red").raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [2, 3]);
  assert.deepEqual([...data], [4, 1, 5, 2, 6, 3]);
  assert.deepEqual(source, before);
});

test("the action contract rejects absent eligibility, invented fields and invalid angles", () => {
  assert.ok("problem" in parsePrimaryAction(JSON.stringify(request), ["say"]));
  for (const operation of [
    { type: "rotate", degrees: 0 },
    { type: "rotate", degrees: 90, uploadTo: "https://example.test" },
    { type: "rotate", degrees: 360 },
    { type: "rotate", degrees: "90" },
  ]) {
    assert.ok("problem" in parsePrimaryAction(JSON.stringify({ ...request, operation }), ["edit_photo"]));
    assert.equal(assetEdit({ ...request, operation }), undefined);
  }
});
