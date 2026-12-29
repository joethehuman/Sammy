import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { printableReviewImages } from "./workspace-image";

test("printable review keeps the whole page and both ends with an overlapping center", async () => {
  const width = 600,
    height = 1000;
  const raw = Buffer.alloc(width * height * 3, 255);
  const band = (top: number, bottom: number, color: number) => {
    raw.fill(color, top * width * 3, bottom * width * 3);
  };
  band(0, 300, 24);
  band(400, 600, 124);
  band(700, 1000, 210);
  const options = { raw: { width, height, channels: 3 as const } };
  const portrait = await sharp(raw, options).png().toBuffer();
  const [whole, top, bottom] = await printableReviewImages(portrait);
  const dimensions = async (image: Buffer) => {
    const { format, width, height } = await sharp(image).metadata();
    assert.equal(format, "jpeg");
    assert.ok(image.length <= 512 * 1024);
    return [width, height];
  };
  assert.deepEqual(await Promise.all([whole, top, bottom].map(dimensions)), [
    [600, 1000],
    [600, 600],
    [600, 600],
  ]);
  const sample = async (image: Buffer, y: number) =>
    (await sharp(image).extract({ left: 100, top: y, width: 1, height: 1 }).raw().toBuffer())[0];
  assert.ok(Math.abs((await sample(top, 40)) - 24) <= 2);
  assert.ok(Math.abs((await sample(top, 500)) - 124) <= 2);
  assert.ok(Math.abs((await sample(bottom, 100)) - 124) <= 2);
  assert.ok(Math.abs((await sample(bottom, 550)) - 210) <= 2);

  const landscape = await sharp(portrait).rotate(90).withMetadata({ orientation: 1 }).jpeg().toBuffer();
  assert.deepEqual(await Promise.all((await printableReviewImages(landscape)).map(dimensions)), [
    [1000, 600],
    [600, 600],
    [600, 600],
  ]);
  const exif = await sharp(portrait).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  assert.deepEqual(await Promise.all((await printableReviewImages(exif)).map(dimensions)), [
    [1000, 600],
    [600, 600],
    [600, 600],
  ]);
});
