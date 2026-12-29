import { decodeVoiceBlock, encodeVoiceBlock } from "./voice-adpcm";

export const compressedUplink = "ima-adpcm-v1";

// A WebSocket frame contains a single independent IMA block, spanning one to
// six 20 ms capture slices. Packet loss cannot corrupt the next predictor.
export function decodeDeviceUplink(block: Buffer, diagnostic: boolean, compactSilence = false) {
  // The board sends a count of 20 ms periods only for all-zero audio. The
  // provider and the capture budget always receive the full decoded duration.
  if (compactSilence && !diagnostic && block.length === 1 && block[0] >= 1 && block[0] <= 6)
    return Buffer.alloc(640 * block[0]);
  if (
    block.length < 164 ||
    block.length > 964 ||
    (block.length - 4) % 160 !== 0 ||
    block[3] !== 1 ||
    (block[block.length - 1] & 0xf0) !== 0
  )
    return;
  const pcm = decodeVoiceBlock(block);
  if (!pcm || !diagnostic) return pcm;

  // Reconstruct the only two legal diagnostic inputs for each 320-sample
  // capture slice. A nonzero peak only proposes a candidate. Exact re-encoding
  // validates the deterministic fixture before scoring its mute or signal.
  const expected = Buffer.alloc(pcm.length);
  for (let offset = 0; offset < pcm.length; offset += 640) {
    let signal = false;
    for (let i = offset + 384; i < offset + 640; i += 2) {
      if (Math.abs(pcm.readInt16LE(i)) > 512) {
        signal = true;
        break;
      }
    }
    if (signal) for (let i = 0; i < 320; i++) expected.writeInt16LE(i % 32 < 16 ? 1024 : -1024, offset + i * 2);
  }
  return encodeVoiceBlock(expected).equals(block) ? expected : undefined;
}
