import { dictationSampleRate, dictationSeconds } from "../lib/dictation";

// Capture at the microphone's native rate. Let Web Audio filter and resample
// the complete clip once so block boundaries don't drop or repeat samples.
async function monoPcm(chunks: Float32Array[], length: number, rate: number) {
  const frames = Math.floor((length * dictationSampleRate) / rate);
  if (!frames) return new ArrayBuffer(0);
  const offline = new OfflineAudioContext(1, frames, dictationSampleRate);
  const buffer = offline.createBuffer(1, length, rate);
  const input = buffer.getChannelData(0);
  let position = 0;
  for (const chunk of chunks) {
    input.set(chunk, position);
    position += chunk.length;
  }
  chunks.length = 0;
  // Some engines copy the samples as soon as the buffer is assigned.
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  const bytes = new DataView(new ArrayBuffer(samples.length * 2));
  for (let i = 0; i < samples.length; i++) {
    bytes.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  }
  return bytes.buffer;
}

export function captureDictation(
  signal: AbortSignal,
  ready: (stop: () => void) => void,
  level: (volume: number, seconds: number) => void,
) {
  signal.throwIfAborted();
  const context = new AudioContext();
  let stream: MediaStream | undefined;
  let node: AudioWorkletNode | undefined;
  let timer: number | undefined;
  let closed = false;
  const chunks: Float32Array[] = [];
  let length = 0;
  const rate = context.sampleRate;
  const releaseMic = () => {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
  };

  function close() {
    closed = true;
    clearTimeout(timer);
    releaseMic();
    node?.port.close();
    node?.disconnect();
    void context.close().catch(() => {});
  }

  const captured = new Promise<void>((resolve, reject) => {
    const interrupted = () => reject(new Error("Recording interrupted."));
    signal.addEventListener("abort", interrupted, { once: true });
    const mic = navigator.mediaDevices
      .getUserMedia({ audio: { channelCount: 1, echoCancellation: true } })
      .then((granted) => {
        stream = granted;
        // The permission prompt can outlive the composer or a cancelled recording.
        if (closed || signal.aborted) {
          releaseMic();
          return;
        }
        granted.getAudioTracks()[0].onended = interrupted;
        // Never keep a granted microphone open waiting indefinitely for the worklet.
        timer = window.setTimeout(interrupted, 5000);
      });
    void Promise.all([context.resume(), context.audioWorklet.addModule("/dictation-processor.js"), mic])
      .then(() => {
        if (closed || signal.aborted || !stream) return;
        const recorder = (node = new AudioWorkletNode(context, "dictation", {
          channelCount: 1,
          channelCountMode: "explicit",
        }));
        let stopping = false;
        function stop() {
          if (stopping || closed) return;
          stopping = true;
          releaseMic();
          clearTimeout(timer);
          timer = window.setTimeout(interrupted, 1500);
          recorder.port.postMessage("finish");
        }
        recorder.onprocessorerror = interrupted;
        recorder.port.onmessage = ({ data }: MessageEvent<Float32Array | null>) => {
          if (closed || signal.aborted) return;
          if (data === null) {
            resolve();
            return;
          }
          if (!length) {
            clearTimeout(timer);
            timer = window.setTimeout(stop, dictationSeconds * 1000);
            ready(stop);
          }
          const block = data.subarray(0, rate * dictationSeconds - length);
          if (!block.length) return;
          chunks.push(block);
          length += block.length;
          let power = 0;
          for (const value of block) power += value * value;
          level(Math.sqrt(power / block.length), length / rate);
          if (length >= rate * dictationSeconds) stop();
        };
        context.createMediaStreamSource(stream).connect(recorder).connect(context.destination);
      })
      .catch(reject);
  });
  return captured.finally(close).then(() => {
    signal.throwIfAborted();
    return monoPcm(chunks, length, rate);
  });
}
