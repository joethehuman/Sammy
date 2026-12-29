// Binjgb is the GB Studio 4.3.3 build. Only the fixed emulator runs in this
// worker; games arrive as cartridge data. See BINJGB-LICENSE.md for its license.
importScripts("./binjgb.js");
self.emulator = { serialCallback() {} };
const clock = 4194304;
const rate = 44100;
const audioFrames = 2048;
const lcdControl = 0xff40, lcdEnabled = 0x80;
const buttons = ["right", "left", "up", "down", "A", "B", "select", "start"];
let core, game, lastSave, held = 0, input = 0, pressed = 0;

function memory(pointer, size) {
  return core.HEAPU8.subarray(pointer, pointer + size);
}

function cartridgeRam(load) {
  const file = core._ext_ram_file_data_new(game);
  try {
    const ram = memory(core._get_file_data_ptr(file), core._get_file_data_size(file));
    if (load) {
      if (load.byteLength !== ram.byteLength) throw Error("Incompatible cartridge save");
      ram.set(new Uint8Array(load));
      core._emulator_read_ext_ram(game, file);
      lastSave = new Uint8Array(load);
    } else if (ram.length) {
      core._emulator_write_ext_ram(game, file);
      // Some games write unchanged RAM every frame. Publish actual changes.
      if (lastSave && ram.every((value, index) => value === lastSave[index])) return;
      lastSave = ram.slice();
      return lastSave.slice().buffer;
    }
  } finally { core._file_data_delete(file); }
}

function setButtons(mask) {
  for (const [index, button] of buttons.entries()) {
    const bit = 1 << index;
    if ((mask ^ held) & bit) core["_set_joyp_" + button](game, mask & bit ? 1 : 0);
  }
  held = mask;
}

async function loadGame({ rom, save }) {
  core = await Binjgb({ locateFile: name => new URL(name, self.location.href).href, print() {} });
  const pointer = core._malloc(rom.byteLength);
  memory(pointer, rom.byteLength).set(new Uint8Array(rom));
  game = core._emulator_new_simple(pointer, rom.byteLength, rate, audioFrames, 0);
  if (!game) throw Error("Invalid cartridge");
  core._emulator_set_default_joypad_callback(game, core._joypad_new());
  if (save.byteLength) cartridgeRam(save);
  self.postMessage({ type: "ready" });
}

function step(seconds) {
  // A touch can start and finish between animation frames. Let the
  // cartridge see the press before it sees the release.
  if ((input | pressed) !== held) setButtons(input | pressed);
  const target = core._emulator_get_ticks_f64(game) + Math.max(0, Math.min(seconds, 0.08)) * clock;
  let pixels;
  const audio = [];
  // At most five display frames and a handful of audio buffers per tick.
  // Treat an unexpected stream of events as an emulation failure.
  let events = 0;
  for (;;) {
    if (++events > 48) throw Error("Cartridge stopped advancing");
    const event = core._emulator_run_until_f64(game, target);
    if (event & 1) {
      pressed = 0;
      // Binjgb also signals a white frame when the ROM switches the LCD off.
      // Leave the last picture on the canvas until the next real frame.
      if (core._emulator_read_mem(game, lcdControl) & lcdEnabled) {
        // The next run can overwrite this buffer, even within the same step.
        pixels ??= new Uint8Array(160 * 144 * 4);
        pixels.set(memory(core._get_frame_buffer_ptr(game), pixels.length));
      }
    }
    if (event & 2) audio.push(memory(core._get_audio_buffer_ptr(game), audioFrames * 2).slice().buffer);
    if (event & 4) break;
  }
  const frame = pixels?.buffer;
  const save = core._emulator_was_ext_ram_updated(game) ? cartridgeRam() : undefined;
  const transfer = [...audio];
  if (frame) transfer.push(frame);
  if (save) transfer.push(save);
  self.postMessage({ type: "step", frame, audio, save }, transfer);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") await loadGame(data);
    else if (game && data.type === "buttons") {
      pressed = data.reset ? 0 : pressed | (data.mask & ~input);
      input = data.mask;
    } else if (game && data.type === "step") step(data.seconds);
  } catch {
    self.postMessage({ type: "error" });
    self.close();
  }
};
