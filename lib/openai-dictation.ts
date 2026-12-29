import { installation } from "./installation";
import { dictationSampleRate } from "./dictation";
import { familyQuestion } from "./family-policy";
import { openAITranscription } from "./openai-config";
import { recordProviderUsage } from "./usage-meter";
import { pcmToVoiceWav, readVoiceBody } from "./voice-speech";

export function dictationEnabled() {
  return installation().dictation.ready;
}

// Both the web composer and a held device button produce one complete 16 kHz mono clip.
export async function transcribeRecording(pcm: Buffer, profile: string, requestSignal: AbortSignal) {
  const { model, keywords } = openAITranscription;
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(45_000)]);
  signal.throwIfAborted();
  const body = new FormData();
  body.set("model", model);
  body.set("file", new Blob([new Uint8Array(pcmToVoiceWav(pcm))], { type: "audio/wav" }), "dictation.wav");
  for (const word of keywords) body.append("keywords[]", word);
  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    body,
    signal,
    cache: "no-store",
    redirect: "error",
    headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY },
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.warn("Voice transcription failed", {
      provider: "openai",
      route: "direct",
      model,
      status: response.status,
    });
    throw new Error("Transcription unavailable.");
  }
  const result = JSON.parse((await readVoiceBody(response.body, 32_768, signal)).toString("utf8"));
  const usage = result?.usage;
  recordProviderUsage(
    profile,
    "openai",
    model,
    usage?.type === "duration" && Number.isFinite(usage.seconds) && usage.seconds > 0
      ? usage
      : { type: "duration", seconds: pcm.length / (dictationSampleRate * 2) },
    response.headers.get("x-request-id"),
  );
  if (typeof result?.text !== "string") throw new Error("Missing transcript.");
  return familyQuestion(result.text);
}
