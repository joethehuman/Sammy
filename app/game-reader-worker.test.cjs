const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const dir = path.join(__dirname, "../public/game-boy");

// A tiny original cartridge makes a held direction change the next displayed
// frame and its battery RAM. No external commercial game or boot ROM required.
function cartridge(colorProgram) {
  const bytes = new Uint8Array(0x8000);
  bytes.set([0xc3, 0x50, 0x01], 0x100);
  bytes.set(Buffer.from("SAMMY INPUT"), 0x134);
  if (colorProgram) bytes[0x143] = 0xc0;
  bytes[0x147] = 0x1b; // MBC5 + RAM + battery
  bytes[0x149] = 2;
  let checksum = 0;
  for (let i = 0x134; i < 0x14d; i++) checksum = (checksum - bytes[i] - 1) & 255;
  bytes[0x14d] = checksum;
  bytes.set(
    colorProgram ?? [
      0x3e,
      0x0a,
      0xea,
      0x00,
      0x00, // Enable cartridge RAM.
      0x3e,
      0x20,
      0xe0,
      0x00, // Select direction keys.
      0xf0,
      0x00,
      0xe6,
      0x01, // A = 0 when Right is held.
      0xea,
      0x00,
      0xa0, // Persist Right state in RAM byte zero.
      0xe0,
      0x47, // Background palette colors 0 and 1.
      0x18,
      0xf5, // Repeat the input read.
    ],
    0x150,
  );
  return bytes.buffer;
}

// A color cartridge shows black stripes, then red stripes. The redraw fits
// entirely between two captures. Compare an LCD shutdown to a white palette.
function transitionCartridge(shutdown, idle = false) {
  const write = (reg, value) => [0x3e, value, 0xe0, reg]; // LD A,n / LDH (reg),A
  const palette = (color) => [
    ...write(0x68, 0x80),
    ...write(0x69, 0xff),
    ...write(0x69, 0x7f),
    ...write(0x69, color & 255),
    ...write(0x69, color >> 8),
  ];
  const vblank = [0xf0, 0x44, 0xfe, 144, 0x20, 0xfa]; // Wait for LY = 144
  const delay = (high) => [0x01, 0, high, 0x0b, 0x78, 0xb1, 0x20, 0xfb]; // Count BC down
  return cartridge([
    ...vblank,
    ...write(0x40, 0),
    ...palette(0),
    0x3e,
    0xaa,
    0xea,
    0,
    0x80, // Stripes in the first row of tile 0
    ...write(0x40, 0x91),
    ...delay(0xe0),
    ...write(0x00, 0x20),
    0xf0,
    0x00,
    0xe6,
    1,
    idle ? 0x28 : 0x20,
    0xfa, // Wait for Right up/down
    ...vblank,
    ...(shutdown ? write(0x40, 0) : palette(0x7fff)),
    ...delay(0x18),
    ...(shutdown ? [] : vblank),
    ...palette(31),
    ...write(0x40, 0x91),
    0x18,
    0xfe,
  ]);
}

function workerHost() {
  const results = [];
  const host = vm.createContext({
    console,
    URL,
    TextDecoder,
    Uint8Array,
    Uint8ClampedArray,
    ArrayBuffer,
    WebAssembly,
    location: new URL("https://example.test/game-boy/player-worker.js"),
    fetch: async () =>
      new Response(fs.readFileSync(path.join(dir, "binjgb.wasm")), {
        headers: { "Content-Type": "application/wasm" },
      }),
    postMessage: (value) => results.push(value),
    close() {},
  });
  host.self = host;
  host.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(dir, name), "utf8"), host);
  host.importScripts("player-worker.js");
  return async (data) => {
    results.length = 0;
    await host.onmessage({ data });
    assert.ok(!results.some((result) => result.type === "error"), JSON.stringify(data.type));
    return results[0];
  };
}

test("real player worker executes a cartridge, two-button input, video, sound and battery writes", async () => {
  const send = workerHost();
  assert.equal((await send({ type: "load", rom: cartridge(), save: new ArrayBuffer(0) })).type, "ready");
  let current;
  for (let i = 0; i < 20; i++) current = await send({ type: "step", seconds: 0.06 });
  assert.equal(current.frame.byteLength, 160 * 144 * 4);
  assert.ok(current.audio.every((part) => part.byteLength === 4096));
  const neutral = createHash("sha256").update(new Uint8Array(current.frame)).digest("hex");
  await send({ type: "buttons", mask: 1 | 16 });
  let ram;
  for (let i = 0; i < 4; i++) {
    current = await send({ type: "step", seconds: 0.06 });
    ram = current.save ?? ram;
  }
  assert.ok(ram);
  assert.equal(new Uint8Array(ram)[0], 0);
  assert.notEqual(createHash("sha256").update(new Uint8Array(current.frame)).digest("hex"), neutral);
  await send({ type: "buttons", mask: 0 });
  const released = await send({ type: "step", seconds: 0.06 });
  assert.equal(new Uint8Array(released.save)[0], 1);
  const resume = workerHost();
  assert.equal((await resume({ type: "load", rom: cartridge(), save: ram })).type, "ready");
});

test("a quick tap reaches the next game frame once, and pausing clears it", async () => {
  const send = workerHost();
  await send({ type: "load", rom: cartridge(), save: new ArrayBuffer(0) });
  const step = () => send({ type: "step", seconds: 0.04 });
  for (let i = 0; i < 30; i++) await step();
  await send({ type: "buttons", mask: 1 });
  await send({ type: "buttons", mask: 0 });
  assert.equal(new Uint8Array((await step()).save)[0], 0);
  assert.equal(new Uint8Array((await step()).save)[0], 1);
  await send({ type: "buttons", mask: 1 });
  await send({ type: "buttons", mask: 0, reset: true });
  assert.equal((await step()).save, undefined);
});

test("hold the previous picture across LCD shutdowns but show a white palette", async () => {
  for (const shutdown of [true, false]) {
    const send = workerHost();
    await send({ type: "load", rom: transitionCartridge(shutdown), save: new ArrayBuffer(0) });
    const colors = [];
    for (let n = 0; n < 64; n++) {
      if (n === 16) await send({ type: "buttons", mask: 1 });
      const { frame } = await send({ type: "step", seconds: 70224 / 4194304 });
      if (!frame) continue;
      const pixels = new Uint32Array(frame);
      const color = pixels.every((pixel) => pixel === pixels[0])
        ? "solid"
        : new Uint8Array(frame)[0] > 128
          ? "red"
          : "black";
      if (color !== colors.at(-1)) colors.push(color);
    }
    assert.deepEqual(colors, shutdown ? ["black", "red"] : ["black", "solid", "red"]);
  }
});

test("raw verification catches LCD shutdowns between captures on either run, allowing boot and palette changes", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "game-replay-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const rom = path.join(temp, "test.gbc"),
    steps = path.join(temp, "steps.json");
  fs.writeFileSync(
    steps,
    JSON.stringify([
      { buttons: [], frames: 16, capture: true },
      { buttons: ["right"], frames: 48, capture: true },
    ]),
  );
  function play(bytes) {
    fs.writeFileSync(rom, new Uint8Array(bytes));
    return spawnSync(
      process.execPath,
      [path.join(__dirname, "../workspace/game-replay.cjs"), dir, rom, steps, path.join(temp, "frames.rgba")],
      { encoding: "utf8", timeout: 10000 },
    );
  }
  for (const idle of [false, true]) {
    const result = play(transitionCartridge(true, idle));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LCD switched off after startup/);
    assert.match(result.stderr, idle ? /idle run/ : /recorded run/);
    const frame = Number(result.stderr.match(/frame (\d+)/)?.[1]);
    assert.ok(frame > 16 && frame < 64);
    assert.equal(fs.existsSync(path.join(temp, "frames.rgba")), false);
  }
  const clean = play(transitionCartridge(false));
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(
    JSON.parse(clean.stdout).samples.map((s) => s.frame),
    [16, 64],
  );
});
