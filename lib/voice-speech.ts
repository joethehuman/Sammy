import { createHash } from "node:crypto";
import { isFamilyAnswer } from "./family-policy";
import { openAISpeech } from "./openai-speech";
import { openAIVoices, type VoicePreset } from "./voice-presets";

export const PCM_TYPE = "application/octet-stream";
export const PCM_CLIP_MIN = 6_400;
export const PCM_CLIP_MAX = 640_000;
export const PCM_REPLY_MAX = 640_000;

export class VoiceBodyTooLarge extends Error {}

export async function readVoiceBody(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal,
) {
  if (!stream) return Buffer.alloc(0);
  signal.throwIfAborted();
  const reader = stream.getReader();
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > limit) {
        stop();
        throw new VoiceBodyTooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

export function validPcmClip(pcm: Buffer, maxBytes = PCM_CLIP_MAX) {
  if (pcm.length < PCM_CLIP_MIN || pcm.length > maxBytes || pcm.length % 2) return false;
  return hasPcmSignal(pcm);
}

export function hasPcmSignal(pcm: Buffer) {
  for (let offset = 0; offset < pcm.length; offset += 2) {
    if (Math.abs(pcm.readInt16LE(offset)) >= 48) return true;
  }
  return false;
}

export function pcmToVoiceWav(pcm: Buffer) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// A private reply can be reused only for its server-issued attempt and current voice.
type SynthesisEntry = {
  until: number;
  pcm: Promise<Buffer>;
  providerMs?: number;
  state: "pending" | "ready" | "failed";
};
export type SynthesisCache = "miss" | "coalesced" | "hit" | "failed";
const spoken = new Map<string, SynthesisEntry>();
let synthesizing = 0;

type AttemptScope = { id: string; deadline: Date };
export const voicePreviewText = "I'm Sammy, your pocket AI agent!";

export function synthesizeVoice(
  answer: string,
  preset: VoicePreset,
  attempt?: AttemptScope,
  profileId?: string,
  speed = 100,
  mode: import("./conversation-mode").ConversationMode = "managed",
  rendered?: Buffer,
): { pcm: Promise<Buffer>; cache: SynthesisCache; providerMs: () => number | undefined } {
  if (mode !== "managed" || !Object.hasOwn(openAIVoices, preset) || !isFamilyAnswer(answer)) {
    throw new Error("Unexpected voice reply.");
  }
  if (!attempt && answer !== voicePreviewText) throw new Error("Voice attempt required.");
  const voice = openAIVoices[preset];
  const digest = createHash("sha256").update(answer).digest("hex");
  const key = `${attempt?.id ?? "preview/" + (profileId ?? "")}/${mode}/${voice}/${speed}/${digest}`;
  const until = attempt?.deadline.getTime() ?? Date.now() + 300_000;
  if (until <= Date.now()) throw new Error("Voice attempt expired.");
  const cached = spoken.get(key);
  if (cached && cached.until > Date.now()) {
    const cache = cached.state === "ready" ? "hit" : cached.state === "pending" ? "coalesced" : "failed";
    return { pcm: cached.pcm, cache, providerMs: () => cached.providerMs };
  }
  if (!cached && spoken.size >= 32) {
    for (const [oldKey, entry] of spoken) {
      if (oldKey.startsWith("preview/") && entry.state !== "pending") {
        spoken.delete(oldKey);
        break;
      }
    }
  }
  if (synthesizing >= 4 || (!cached && spoken.size >= 32)) throw new Error("Speech synthesis is busy.");
  const started = performance.now();
  synthesizing += 1;
  async function render() {
    if (rendered && attempt && rendered.length <= PCM_REPLY_MAX) return rendered;
    const audio = await openAISpeech(answer, preset, AbortSignal.timeout(25_000), speed, profileId);
    if (!audio || audio.length > PCM_REPLY_MAX) throw new Error("Verified voice unavailable.");
    return audio;
  }
  const entry: SynthesisEntry = {
    until,
    pcm: render().finally(() => {
      synthesizing -= 1;
    }),
    state: "pending",
  };
  spoken.set(key, entry);
  const expire = () => {
    if (spoken.get(key) === entry) spoken.delete(key);
  };
  setTimeout(expire, Math.max(1, until - Date.now())).unref();
  void entry.pcm.then(
    () => {
      entry.state = "ready";
      entry.providerMs = Math.round(performance.now() - started);
    },
    () => {
      entry.state = "failed";
      entry.until = Math.min(until, Date.now() + 2_000);
      setTimeout(expire, 2_000).unref();
    },
  );
  return { pcm: entry.pcm, cache: "miss", providerMs: () => entry.providerMs };
}
