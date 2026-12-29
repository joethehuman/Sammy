// Independent mono IMA ADPCM blocks. Header: first PCM16LE sample, step
// index, number of unused trailing nibbles (0 or 1). Codes are low nibble first.
const steps = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428,
  4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385,
  24623, 27086, 29794, 32767,
];
const adjustment = [-1, -1, -1, -1, 2, 4, 6, 8];

function advance(state: { sample: number; index: number }, code: number) {
  const step = steps[state.index];
  const delta = (step >> 3) + (code & 4 ? step : 0) + (code & 2 ? step >> 1 : 0) + (code & 1 ? step >> 2 : 0);
  state.sample = Math.max(-32768, Math.min(32767, state.sample + (code & 8 ? -delta : delta)));
  state.index = Math.max(0, Math.min(88, state.index + adjustment[code & 7]));
}

export function encodeVoiceBlock(pcm: Buffer) {
  const count = pcm.length / 2;
  if (!Number.isInteger(count) || count < 1 || count > 2048) throw new Error("Invalid PCM block");
  const block = Buffer.alloc(4 + (count >> 1));
  const state = { sample: pcm.readInt16LE(0), index: 0 };
  const initialDelta = count > 1 ? Math.abs(pcm.readInt16LE(2) - state.sample) : 0;
  while (state.index < 88 && steps[state.index] < initialDelta) state.index++;
  block.writeInt16LE(state.sample);
  block[2] = state.index;
  block[3] = (count - 1) & 1;
  for (let i = 1; i < count; i++) {
    const diff = pcm.readInt16LE(2 * i) - state.sample;
    const step = steps[state.index];
    let code = diff < 0 ? 8 : 0;
    let remaining = Math.abs(diff);
    if (remaining >= step) {
      code |= 4;
      remaining -= step;
    }
    if (remaining >= step >> 1) {
      code |= 2;
      remaining -= step >> 1;
    }
    if (remaining >= step >> 2) code |= 1;
    block[4 + ((i - 1) >> 1)] |= code << (((i - 1) & 1) * 4);
    advance(state, code);
  }
  return block;
}

export function decodeVoiceBlock(block: Buffer) {
  if (block.length < 4 || block.length > 1028 || block[2] > 88 || block[3] > 1) return;
  const count = 1 + 2 * (block.length - 4) - block[3];
  if (count < 1 || count > 2048) return;
  const state = { sample: block.readInt16LE(0), index: block[2] };
  const pcm = Buffer.allocUnsafe(count * 2);
  pcm.writeInt16LE(state.sample);
  for (let i = 1; i < count; i++) {
    const byte = block[4 + ((i - 1) >> 1)];
    advance(state, (byte >> (((i - 1) & 1) * 4)) & 15);
    pcm.writeInt16LE(state.sample, 2 * i);
  }
  return pcm;
}
