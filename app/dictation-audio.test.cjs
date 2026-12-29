const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { captureDictation } = require("./dictation-audio.ts");

function replace(t, target, key, value) {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  t.after(() => (old ? Object.defineProperty(target, key, old) : Reflect.deleteProperty(target, key)));
}

function setup(t, grant) {
  replace(t, globalThis, "window", globalThis);
  replace(t, navigator, "mediaDevices", { getUserMedia: grant });
  let processor;
  class Processor {
    port = {
      postMessage: (data) => {
        const copy = structuredClone(data);
        queueMicrotask(() => this.receive({ data: copy }));
      },
    };
  }
  replace(
    t,
    globalThis,
    "AudioContext",
    class {
      sampleRate = 16_000;
      audioWorklet = {
        addModule: async (url) => {
          vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../public", url), "utf8"), {
            sampleRate: this.sampleRate,
            AudioWorkletProcessor: Processor,
            registerProcessor(name, ctor) {
              processor = new ctor();
            },
          });
        },
      };
      async resume() {}
      async close() {}
      createMediaStreamSource() {
        return {
          connect(node) {
            // Cross several 50 ms boundaries, ending partway through the final block.
            for (let i = 0; i < 31; i++) processor.process([[new Float32Array(128).fill(i % 2 ? -0.5 : 0.25)]]);
            return node;
          },
        };
      }
    },
  );
  replace(
    t,
    globalThis,
    "AudioWorkletNode",
    class {
      port = { postMessage: () => processor.port.onmessage(), close() {} };
      constructor() {
        processor.receive = (event) => this.port.onmessage(event);
      }
      connect() {}
      disconnect() {}
    },
  );
  replace(
    t,
    globalThis,
    "OfflineAudioContext",
    class {
      createBuffer(_, length) {
        const data = new Float32Array(length);
        return { getChannelData: () => data };
      }
      createBufferSource() {
        // A Web Audio engine can snapshot the buffer on assignment.
        const context = this;
        return {
          set buffer(value) {
            context.copy = value.getChannelData(0).slice();
          },
          connect() {},
          start() {},
        };
      }
      async startRendering() {
        return { getChannelData: () => this.copy };
      }
    },
  );
}

test("the worklet and WAV input preserve nonzero samples and the last partial block", async (t) => {
  let stopped = false;
  const track = {
    stop() {
      stopped = true;
    },
  };
  setup(t, async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }));
  const pcm = await captureDictation(
    AbortSignal.timeout(2000),
    (stop) => stop(),
    (level) => assert.ok(level > 0.2),
  );
  assert.ok(stopped);
  const data = new DataView(pcm);
  assert.equal(data.byteLength, 31 * 128 * 2);
  for (let i = 0; i < 31 * 128; i++) assert.equal(data.getInt16(i * 2, true), i & 128 ? -16384 : 8192);
});

test("a late microphone grant after cancellation stops every track without recording", async (t) => {
  let grant,
    stopped = 0;
  setup(
    t,
    () =>
      new Promise((resolve) => {
        grant = resolve;
      }),
  );
  const controller = new AbortController();
  const pending = captureDictation(
    controller.signal,
    () => assert.fail("Unexpected capture"),
    () => {},
  );
  controller.abort();
  await assert.rejects(pending);
  grant({
    getTracks: () =>
      Array.from({ length: 2 }, () => ({
        stop() {
          stopped++;
        },
      })),
  });
  await Promise.resolve();
  assert.equal(stopped, 2);
});
