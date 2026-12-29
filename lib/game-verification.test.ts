import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import { gameSourceEvidence, inspectGameRom, readGameReplay } from "./game-verification";
import { validResultName, requestedOutput } from "./workspace-files";

const playtest = [
  { buttons: [], frames: 130 },
  { buttons: ["start"], frames: 3 },
  { buttons: ["right", "a"], frames: 32 },
];

test("only a valid bounded color cartridge is admitted", () => {
  assert.equal(requestedOutput("gbc"), "gbc");
  assert.equal(validResultName("Moon Garden.gbc"), true);
  assert.equal(validResultName("Moon Garden.gbc.html"), false);
  const bytes = Buffer.alloc(32768);
  Buffer.from(
    "ceed6666cc0d000b03730083000c000d0008111f8889000edccc6ee6ddddd999bbbb67636e0eecccdddc999fbbb9333e",
    "hex",
  ).copy(bytes, 0x104);
  Buffer.from("MOON GARDEN").copy(bytes, 0x134);
  bytes[0x143] = 0xc0;
  for (let i = 0x134; i <= 0x14c; i++) bytes[0x14d] -= bytes[i] + 1;
  bytes.writeUInt16BE(
    bytes.reduce((sum, b) => (sum + b) & 65535, 0),
    0x14e,
  );
  assert.equal(inspectGameRom(bytes).title, "MOON GARDEN");
  bytes[0x200] ^= 1;
  assert.throws(() => inspectGameRom(bytes), /checksum/);
  assert.throws(() => inspectGameRom(Buffer.alloc(16384)), /4 MiB/);
});

test("game review inspects native strings, GB Studio scenes and declared inputs from a complete source snapshot", () => {
  const files: Record<string, Uint8Array> = {
    "game/README.md": Buffer.from("Reach the bridge. Hold Right, press A to jump."),
    "game/playtest.json": Buffer.from(JSON.stringify(playtest)),
    "game/src/hints.c": Buffer.from('const char *hint = "Look under the bridge";'),
    "game/project/title.gbsres": Buffer.from(
      JSON.stringify({
        _resourceType: "scene",
        name: "Bridge",
        script: [{ command: "EVENT_TEXT", args: { text: ["Go east."] } }],
      }),
    ),
  };
  for (let i = 0; i < 140; i++) files["game/assets/tiles/" + i + ".png"] = Uint8Array.of(i);
  const archive = () => Buffer.from(zipSync(files, { level: 0 }));
  const evidence = gameSourceEvidence(archive());
  assert.equal(evidence.fileCount, 144);
  assert.deepEqual(evidence.steps, playtest);
  assert.deepEqual(evidence.scenes, ["Bridge"]);
  assert.match(evidence.authoredText, /Look under the bridge/);
  assert.match(evidence.authoredText, /Go east/);
  delete files["game/playtest.json"];
  assert.throws(() => gameSourceEvidence(archive()), /playtest.json/);
  for (const steps of [
    [{ buttons: [], frames: 1 }],
    [
      { buttons: [], frames: 2 },
      { buttons: ["escape"], frames: 1 },
    ],
    Array(12).fill({ buttons: ["a"], frames: 600 }),
    Array(2).fill({ buttons: [], frames: 12 }),
  ]) {
    assert.throws(() => readGameReplay(Buffer.from(JSON.stringify(steps))));
  }
});

test("turn-based games can replay a full puzzle with repeated button presses", () => {
  const route = Array.from({ length: 60 }, (_, i) => ({ buttons: i % 2 ? [] : ["up"], frames: 4 }));
  assert.equal(readGameReplay(Buffer.from(JSON.stringify(route))).length, 60);
});

test("review can capture specific points in a long playthrough", () => {
  const step = { buttons: ["a"], frames: 30, capture: true };
  const trace = [step, ...playtest, step];
  assert.deepEqual(readGameReplay(Buffer.from(JSON.stringify(trace))), trace);
  assert.throws(() => readGameReplay(Buffer.from(JSON.stringify(Array(5).fill(step)))), /four/);
});

test("named cold-start routes share the existing byte and frame budgets with the primary", () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
  const files: Record<string, Buffer> = {
    "game/README.md": Buffer.from("Move and deliver."),
    "game/playtest.json": encode(playtest),
  };
  const evidence = () => gameSourceEvidence(Buffer.from(zipSync(files, { level: 0 })));
  files["game/playtests/retry.json"] = encode(playtest);
  files["game/playtests/collision.json"] = encode([
    { buttons: ["left"], frames: 3, capture: true },
    { buttons: [], frames: 18 },
  ]);
  files["game/notes/experiment.json"] = Buffer.from("Not a recording");
  assert.deepEqual(
    evidence().recordings.map((r) => r.path),
    ["game/playtest.json", "game/playtests/collision.json", "game/playtests/retry.json"],
  );
  assert.equal(evidence().recordings[1].steps[0].capture, true);
  files["game/playtest-retry.json"] = encode(playtest);
  assert.equal(evidence().recordings.length, 3);
  files["game/playtest-retry.json"] = encode(playtest.slice(1));
  assert.throws(evidence, /Conflicting/);
  delete files["game/playtest-retry.json"];
  files["game/playtests/invalid.json"] = Buffer.from("{oops");
  assert.throws(evidence, /game\/playtests\/invalid\.json/);
  delete files["game/playtests/invalid.json"];
  files["game/playtests/retry.json"] = encode(Array(8).fill({ buttons: ["a"], frames: 600 }));
  assert.throws(evidence, /4800 frames combined/);
  files["game/playtests/retry.json"] = Buffer.concat([Buffer.alloc(11880, 32), encode(playtest)]);
  assert.throws(evidence, /12000 bytes combined/);
  for (const slug of ["retry", "near-miss", "second_hit", "extra"])
    files["game/playtests/" + slug + ".json"] = encode(playtest);
  assert.throws(evidence, /four alternate/);
});

test("review images address the correct samples from five independent recordings", async () => {
  const { gameReplayReview } = await import("./game-verification");
  const sharp = (await import("sharp")).default;
  const traces = Array.from({ length: 5 }, (_, i) => {
    const rgba = Buffer.alloc(160 * 144 * 4);
    for (let p = 0; p < rgba.length; p += 4) {
      rgba[p] = i * 42;
      rgba[p + 3] = 255;
    }
    return {
      route: { path: i === 0 ? "game/playtest.json" : `game/playtests/route-${i}.json`, steps: playtest },
      receipt: {
        sha256: "test",
        traceHash: "trace-" + i,
        frames: 165,
        firstResponseFrame: 133,
        audio: { sampleRate: 48000, framesPerBuffer: 4096, buffers: 12, varyingBuffers: 2, sha256: "pcm-" + i },
        samples: [
          { frame: 130, buttons: [] },
          { frame: 165, buttons: ["right", "a"] },
        ],
      },
      pixels: Buffer.concat([rgba, rgba]),
    };
  });
  const review = await gameReplayReview(traces);
  assert.equal(review.frames.length, 3);
  for (const [i, r] of review.recordings.entries()) {
    const [point, end] = r.sampledFrames;
    assert.equal(point.image, Math.floor(i / 2) + 1);
    assert.equal(point.row, (i % 2) + 1);
    assert.equal(end.column, 2);
    assert.equal(r.measuredAudio.sha256, "pcm-" + i);
    const { data } = await sharp(review.frames[point.image - 1])
      .extract({ left: 0, top: (point.row! - 1) * 292, width: 1, height: 1 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.ok(Math.abs(data[0] - i * 42) <= 3);
  }
  const single = await gameReplayReview([traces[0]]);
  assert.equal(single.frames.length, 2);
  assert.deepEqual(
    single.recordings[0].sampledFrames.map((s) => s.image),
    [1, 2],
  );
});
