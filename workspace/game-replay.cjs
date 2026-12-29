// Run the fixed browser core in the isolated verifier with the canonical ROM and replay.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const [coreDir, romPath, stepsPath, outputPath] = process.argv.slice(2);
// Load the upstream script as its browser build regardless of package.json type.
const loader = fs.readFileSync(path.join(coreDir, "binjgb.js"), "utf8");
const Binjgb = vm.runInThisContext("(function(){ " + loader + "\nreturn Binjgb; })()");
const names = ["a","b","start","select","up","down","left","right"];
const frameTicks = 70224;
const lcdControl = 0xff40, lcdEnabled = 0x80;
const rom = fs.readFileSync(romPath);
const steps = JSON.parse(fs.readFileSync(stepsPath, "utf8"));
globalThis.emulator = {serialCallback() {}};

async function runReplay() {
  const wasm = fs.readFileSync(path.join(coreDir, "binjgb.wasm"));
  async function machine() {
    const core = await Binjgb({wasmBinary: wasm, print() {}, printErr() {}});
    const romPtr = core._malloc(rom.length);
    core.HEAPU8.set(rom, romPtr);
    const e = core._emulator_new_simple(romPtr, rom.length, 48000, 4096, 0);
    if (!e) throw Error("Emulator refused cartridge");
    core._emulator_set_default_joypad_callback(e, core._joypad_new());
    const length = core._get_frame_buffer_size(e);
    if (length !== 160 * 144 * 4) throw Error("Unexpected framebuffer");
    return {core,e,view:Buffer.alloc(length),shown:false};
  }
  function checkFrame(machine, frame, idle) {
    const {core,e,view} = machine;
    // A shutdown fires its own frame event. Catch it before the player can
    // hide it, even if the LCD comes back on during the same input step.
    if (!(core._emulator_read_mem(e, lcdControl) & lcdEnabled)) {
      if (machine.shown) {
        throw Error(`LCD switched off after startup on the ${idle ? "idle" : "recorded"} run at frame ${frame}. ` +
          "This can flash white. Keep the LCD on. Update changed tiles or prepare a hidden map and switch at VBlank. Rebuild and replay the same route.");
      }
      return;
    }
    const start = core._get_frame_buffer_ptr(e);
    view.set(core.HEAPU8.subarray(start, start + view.length));
    machine.shown ||= visible(view);
  }
  const audioTrace = crypto.createHash("sha256");
  let audioBuffers = 0, varyingAudioBuffers = 0;
  function advance(machine, count) {
    const {core,e} = machine;
    const startTick = core._emulator_get_ticks_f64(e);
    const target = startTick + frameTicks * count;
    let ticks = startTick;
    for (let n = 0; n < count * 8 + 16; n++) {
      const event = core._emulator_run_until_f64(e, target);
      const next = core._emulator_get_ticks_f64(e);
      if (event & 1) {
        const offset = Math.min(count, Math.max(1, Math.ceil((next - startTick) / frameTicks)));
        checkFrame(machine, frames + offset, machine === neutral);
      }
      if (machine === playing && (event & 2)) {
        const start = core._get_audio_buffer_ptr(e);
        const pcm = core.HEAPU8.subarray(start, start + 4096 * 2);
        audioTrace.update(pcm);
        audioBuffers++;
        // Compare within each channel. A constant left/right offset is silence.
        if (pcm.some((sample, i) => sample !== pcm[i % 2])) varyingAudioBuffers++;
      }
      if (event & 4) {
        if (next < target) break;
        return;
      }
      if (next < ticks) break;
      ticks = next;
    }
    throw Error("Cartridge stopped advancing");
  }
  function visible(bytes) {
    const first = bytes.readUInt32LE(0);
    for (let i = 4; i < bytes.length; i += 4) if (bytes.readUInt32LE(i) !== first) return true;
    return false;
  }
  const playing = await machine(), neutral = await machine(), samples = [];
  const trace = crypto.createHash("sha256");
  let frames = 0, responded = false, hadInput = false, firstResponse;
  const marked = [];
  for (const {buttons, frames:count, capture} of steps) {
    for (const name of names) {
      const key = name === "a" || name === "b" ? name.toUpperCase() : name;
      playing.core["_set_joyp_" + key](playing.e, Number(buttons.includes(name)));
    }
    advance(playing, count);
    advance(neutral, count);
    frames += count;
    const view = playing.view;
    trace.update(view);
    hadInput ||= Boolean(buttons.length);
    if (!visible(view)) {
      if (capture) throw Error("The marked frame is blank. Capture the intended moment after the screen finishes drawing.");
      continue;
    }
    const differs = !view.equals(neutral.view);
    if (!hadInput && differs) throw Error("The neutral playtest did not reproduce its starting state");
    if (differs && !responded) firstResponse = samples.length;
    responded ||= differs;
    if (capture) marked.push(samples.length);
    samples.push({view:Buffer.from(view), frame:frames, buttons});
  }
  if (!responded || samples.length < 2) throw Error("Choose a playtest that enters gameplay and shows a visible response to input");
  const selected = [...new Set([...marked, 0, firstResponse, Math.floor((samples.length-1)/2), samples.length-1])].slice(0,4).sort((a,b)=>a-b);
  fs.writeFileSync(outputPath === "-" ? 3 : outputPath, Buffer.concat(selected.map(i=>samples[i].view)), {flag:"wx"});
  console.log(JSON.stringify({sha256:crypto.createHash("sha256").update(rom).digest("hex"),
    audio:{sampleRate:48000,framesPerBuffer:4096,buffers:audioBuffers,varyingBuffers:varyingAudioBuffers,sha256:audioTrace.digest("hex")},
    frames, traceHash:trace.digest("hex"), samples:selected.map(i=>({frame:samples[i].frame,buttons:samples[i].buttons})), firstResponseFrame:samples[firstResponse].frame}));
}
runReplay().catch(error => {console.error(error.message);process.exitCode=1;});
