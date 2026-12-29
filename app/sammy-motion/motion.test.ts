import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { avatarPresets } from "../../lib/voice-presets";
import { canvasSize, expressionSize, spriteSize, sprite } from "./art";
import { turnPuppet } from "./mesh";
import { nearby, swimRig } from "./swim";

async function pixels(path: string, width: number, height: number) {
  const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, width);
  assert.equal(info.height, height);
  return new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
}

test("every skin keeps its exact PNG at rest and returns to it after blinking and smiling", async () => {
  for (const { id } of avatarPresets) {
    const base = await pixels(`public/avatars/${id}.png`, spriteSize, spriteSize);
    const sheet = await pixels(
      `public/avatars/expressions/${id}.png`,
      expressionSize.width,
      expressionSize.height,
    );
    const render = turnPuppet(sprite(base, sheet));
    const { pose, state } = swimRig().step(1 / 60, null);
    const original = new Uint32Array(canvasSize ** 2);
    const offset = (canvasSize - spriteSize) / 2;
    for (let y = 0; y < spriteSize; y++)
      for (let x = 0; x < spriteSize; x++) {
        const pixel = base[y * spriteSize + x];
        if (pixel >>> 24) original[(offset + y) * canvasSize + offset + x] = pixel;
      }
    assert.deepEqual(render(pose, state), original, id);
    assert.notDeepEqual(render(pose, { ...state, faceFrame: 9 }), original, id);
    assert.notDeepEqual(render(pose, { ...state, jawFrame: 6 }), original, id);
    assert.deepEqual(render(pose, state), original, id);
    const forward = render({ ...pose, turn: 0, nod: 0.2 }, state);
    assert.notDeepEqual(forward, original);
    assert.ok(forward.filter(Boolean).length > 5000);
    assert.ok(!forward.subarray(0, canvasSize).some(Boolean));
    assert.ok(!forward.subarray(-canvasSize).some(Boolean));
  }
});

test("nearby movement turns through center, nods in both directions and settles at any refresh rate", () => {
  assert.equal(nearby(0, 0, 0), null);
  assert.equal(nearby(170, 0, 25), null);
  assert.ok(nearby(42, 0, 25));
  for (const rate of [60, 90, 120]) {
    const rig = swimRig();
    function follow(x: number, y: number) {
      const target = nearby(x, y, 25);
      const samples = Array.from({ length: rate }, () => rig.step(1 / rate, target));
      for (let i = 1; i < samples.length; i++) {
        assert.ok(Math.abs(samples[i].pose.turn - samples[i - 1].pose.turn) <= 4.56 / rate);
        assert.ok(Math.abs(samples[i].pose.nod - samples[i - 1].pose.nod) <= 1.15 / rate);
      }
      return samples.at(-1)!;
    }
    assert.ok(follow(-30, 0).pose.turn < -0.99);
    assert.ok(follow(30, 0).pose.turn > 0.99);
    const up = follow(0, -25);
    const down = follow(0, 25);
    assert.ok(Math.abs(up.pose.turn) < 0.01 && Math.abs(down.pose.turn) < 0.01);
    assert.ok(up.pose.nod < -0.18 && down.pose.nod > 0.2);
    assert.ok(up.y < -2.5 && down.y > 2.8);
    assert.ok(follow(200, 0).still);
  }
});

test("the idle timer wakes for a blink and immediately yields to the pointer", () => {
  const rig = swimRig();
  const rest = rig.step(1 / 60, null);
  assert.ok(rest.sleep > 2);
  const blink = rig.step(rest.sleep, null);
  assert.notEqual(blink.state.faceFrame, rest.state.faceFrame);
  assert.equal(blink.sleep, 0);
  const follow = rig.step(1 / 60, nearby(-30, 0, 25));
  assert.ok(follow.pose.turn < 1 && !follow.still && !follow.sleep);
});
