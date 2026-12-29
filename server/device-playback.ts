import { setTimeout as sleep } from "node:timers/promises";

// Send only already-produced PCM. A shared clock bounds how far the board
// can play ahead, even if many provider chunks or reply boundaries queue up.
export function devicePlayback(
  event: (type: string, replyId: string) => void,
  write: (frame: Buffer, signal: AbortSignal) => unknown,
  {
    leadMs = 0,
    frameSamples = 640,
    fixedFrames = false,
  }: { leadMs?: number; frameSamples?: number; fixedFrames?: boolean } = {},
) {
  let controller = new AbortController();
  let active: string | undefined, released: string | undefined;
  let tail: Promise<void> = Promise.resolve();
  let pendingBytes = 0,
    mediaUntil = 0;
  const frameBytes = frameSamples * 2;
  let remainder = Buffer.alloc(0);
  function stop() {
    controller.abort();
    controller = new AbortController();
    const last = active ?? released;
    if (last) event("reply.stop", last);
    active = released = undefined;
    pendingBytes = mediaUntil = 0;
    remainder = Buffer.alloc(0);
    tail = Promise.resolve();
  }
  async function waitUntil(time: number, signal: AbortSignal) {
    const delay = time - performance.now();
    if (delay > 0) await sleep(delay, undefined, { signal });
  }
  async function send(frame: Buffer, signal: AbortSignal) {
    const duration = frame.length / 32;
    if (leadMs) await waitUntil(mediaUntil + duration - leadMs, signal);
    if (signal.aborted) return;
    await write(frame, signal);
    if (signal.aborted) return;
    pendingBytes -= frame.length;
    mediaUntil = Math.max(mediaUntil, performance.now()) + duration;
    if (!leadMs) await waitUntil(mediaUntil, signal);
  }
  async function flush(signal: AbortSignal) {
    if (!remainder.length) return;
    const last = remainder;
    remainder = Buffer.alloc(0);
    await send(last, signal);
  }
  function append(id: string, pcm: Buffer) {
    const signal = controller.signal;
    pendingBytes += pcm.length;
    tail = tail
      .then(async () => {
        if (signal.aborted) return;
        if (active !== id) {
          await flush(signal);
          if (signal.aborted) return;
          if (active) event("reply.end", active);
          active = id;
          released = undefined;
          event("reply.start", id);
        }
        const audio = remainder.length ? Buffer.concat([remainder, pcm]) : pcm;
        const end = fixedFrames ? audio.length - (audio.length % frameBytes) : audio.length;
        remainder = end < audio.length ? Buffer.from(audio.subarray(end)) : Buffer.alloc(0);
        for (let offset = 0; offset < end && !signal.aborted; offset += frameBytes) {
          await send(audio.subarray(offset, Math.min(offset + frameBytes, end)), signal);
        }
      })
      .catch((error) => {
        if (!signal.aborted) throw error;
      });
    return tail;
  }
  function end(id: string) {
    const signal = controller.signal;
    let drainUntil = 0;
    tail = tail
      .then(async () => {
        if (signal.aborted || id !== active) return;
        await flush(signal);
        if (signal.aborted) return;
        event("reply.end", id);
        released = id;
        active = undefined;
        drainUntil = mediaUntil;
      })
      .catch((error) => {
        if (!signal.aborted) throw error;
      });
    // Send the end marker immediately after the last frame, so a short reply
    // can start on the board. A caller waiting for playback/rearm gets the
    // media deadline. Do not hold the transmit queue behind that deadline.
    return tail
      .then(() => waitUntil(drainUntil, signal))
      .catch((error) => {
        if (!signal.aborted) throw error;
      });
  }
  return {
    stop,
    append,
    end,
    get pendingBytes() {
      return pendingBytes;
    },
    get busy() {
      return pendingBytes > 0 || mediaUntil > performance.now();
    },
  };
}
export type DevicePlayback = ReturnType<typeof devicePlayback>;
