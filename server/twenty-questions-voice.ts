import { familyDecline, familyReviewUnavailable, reviewFamilyPublication } from "../lib/family-publication";
import { spokenProjectReceipt } from "../lib/voice-turn";
import type { ConversationMode } from "../lib/conversation-mode";
import { openAISpeech } from "../lib/openai-speech";
import type { RealtimeConnection } from "../lib/realtime-conversation";
import type { VoicePreset } from "../lib/voice-presets";
import type { RoundIntent } from "../lib/handheld/turn-intent";
import { playTwentyQuestions, type Round } from "../lib/handheld/twenty-questions";
import type { SpeechRenditionMarks } from "../lib/family-voice-timing";
import { launchCue, type DeviceProgram } from "../lib/handheld/device-games";

type GameVoice = { profile: string; mode: ConversationMode; voice: VoicePreset; speed: number };
type HeardTurn = { session: Pick<RealtimeConnection, "speakVerifiedText">; item?: string };

export async function renderGameSpeech(
  script: string,
  settings: GameVoice,
  signal: AbortSignal,
  heard?: HeardTurn,
  onRendition?: (marks: SpeechRenditionMarks) => void,
) {
  // The private voice uses the normal device playback stream.
  if (settings.mode === "deepseek") return;
  const read = () =>
    openAISpeech(script, settings.voice, signal, settings.speed, settings.profile, onRendition);
  const first = heard
    ? await heard.session.speakVerifiedText(script, heard.item, onRendition).catch(() => null)
    : await read();
  if (first) return first;
  signal.throwIfAborted();
  // Retry just the approved words in the same voice when the rendition changes.
  const retry = await read();
  if (!retry) throw new Error("Game speech did not match the question");
  return retry;
}

export async function playSpokenTwentyQuestions(
  round: Round | null,
  question: string,
  signal: AbortSignal,
  settings: GameVoice,
  heard?: HeardTurn,
  onRendition?: (marks: SpeechRenditionMarks) => void,
  onReview?: () => void,
  move?: RoundIntent,
) {
  let play = await playTwentyQuestions(round, question, signal, undefined, settings.profile, move);
  if (!play) return;
  if (settings.mode === "managed") {
    const published =
      play.view.gameText && play.text !== play.view.gameText
        ? [play.text, play.view.gameText].join("\n")
        : play.text;
    const verdict = await reviewFamilyPublication(published, settings.profile, signal);
    onReview?.();
    if (verdict !== "allowed") {
      play = {
        round: null,
        text: verdict === "declined" ? familyDecline : familyReviewUnavailable,
        view:
          play.view.gamePhase === "off"
            ? play.view
            : { gamePhase: "ended", gameCount: 0, gameText: "Round ended" },
      };
    }
  }
  const pcm = await renderGameSpeech(play.text, settings, signal, heard, onRendition);
  return { ...play, pcm };
}

// Only app-owned scripts enter this bounded cache. No user or assistant
// text, attached audio or unverified renditions. A cache hit still needs
// the usual current-request, permission and playback checks.
const fixedAudio = new Map<string, Buffer>();
async function fixedSpeech(
  script: string,
  settings: GameVoice,
  signal: AbortSignal,
  render: () => Promise<Buffer | null | undefined>,
) {
  signal.throwIfAborted();
  const key = JSON.stringify([settings.profile, settings.mode, settings.voice, settings.speed, script]);
  const hit = fixedAudio.get(key);
  if (hit) return hit;
  const pcm = await render();
  signal.throwIfAborted();
  if (!pcm?.length || pcm.length % 2) throw new Error("Verified speech unavailable");
  if (pcm.length <= 512_000) {
    if (fixedAudio.size >= 32) fixedAudio.delete(fixedAudio.keys().next().value!);
    fixedAudio.set(key, pcm);
  }
  return pcm;
}

export function renderProjectReceipt(settings: GameVoice, signal: AbortSignal, render = renderGameSpeech) {
  return fixedSpeech(spokenProjectReceipt, settings, signal, () =>
    render(spokenProjectReceipt, settings, signal),
  );
}

export const durationQuestion = "How long should I set the timer for?";
export const alertQuestion = "What time or duration should I use?";

export function renderAlertQuestion(
  script: typeof durationQuestion | typeof alertQuestion,
  settings: GameVoice,
  signal: AbortSignal,
  render: () => Promise<Buffer | null | undefined>,
) {
  return fixedSpeech(script, settings, signal, render);
}

export function renderLaunchCue(
  program: DeviceProgram,
  settings: GameVoice,
  signal: AbortSignal,
  render: (text: string) => Promise<Buffer | null | undefined>,
) {
  const script = launchCue(program);
  return fixedSpeech(script, settings, signal, () => render(script));
}
