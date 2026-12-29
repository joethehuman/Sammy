// Always charge decoded audio. Older boards can send a six-second ring plus
// a frame in one burst. Flow-controlled calls have a larger local reserve,
// but only 2.4 seconds in flight and at most 2x catch-up. Accrue that reserve
// at capture speed instead of allowing a caller to front-load 20 seconds.
// A cold board can already hold the legacy six seconds when call.start
// first reaches us. Give it that credit without widening the burst limit.
const legacy = 6 * 32_000 + 8192;
export const audioWindowBytes = 2400 * 32;
export const audioAckBytes = 640 * 32;
export const noteAckBytes = 1920 * 32;
export const audioStallMs = 15_000;

export function deviceCaptureBudget(now: number, flow = false) {
  const capacity = flow ? 20 * 32_000 + 8192 : legacy;
  const burst = flow ? audioWindowBytes + 8192 : legacy;
  let available = legacy,
    immediate = burst,
    last = now;
  return {
    consume(bytes: number, at: number) {
      const elapsed = Math.max(0, at - last);
      available = Math.min(capacity, available + elapsed * 36);
      immediate = Math.min(burst, immediate + elapsed * 72);
      last = Math.max(at, last);
      if (bytes > available || bytes > immediate) return false;
      available -= bytes;
      immediate -= bytes;
      return true;
    },
    get remaining() {
      return Math.floor(Math.min(available, immediate));
    },
  };
}
