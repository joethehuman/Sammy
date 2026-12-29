import { voicePreview } from "../../../../lib/voice-preview";
import { synthesizeVoice, voicePreviewText } from "../../../../lib/voice-speech";

export async function POST(request: Request) {
  return voicePreview(
    request,
    (voice, profile, speed) => synthesizeVoice(voicePreviewText, voice, undefined, profile, speed).pcm,
  );
}
