// Numeric diagnostics for PCM16 media. No samples or transcript are emitted.
export function pcmLevels(pcm: Buffer) {
  let peak = 0,
    sumSquares = 0;
  for (let offset = 0; offset < pcm.length; offset += 2) {
    const sample = pcm.readInt16LE(offset);
    peak = Math.max(peak, Math.abs(sample));
    sumSquares += sample * sample;
  }
  return { peak, rms: pcm.length ? Math.round(Math.sqrt(sumSquares / (pcm.length / 2))) : 0 };
}
