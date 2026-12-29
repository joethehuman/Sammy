import { openAISpeech, spokenWords } from "../lib/openai-speech";
import { realtimeConnection, type RealtimeConnection } from "../lib/realtime-conversation";
import { SpeechFailure, speechFailure } from "../lib/realtime-speech-error";
import { spokenProjectReceipt } from "../lib/voice-turn";
import { renderLaunchCue, renderProjectReceipt } from "./twenty-questions-voice";
import { launchCue } from "../lib/handheld/device-games";
import type { VoicePreset } from "../lib/voice-presets";
import { PCM_REPLY_MAX } from "../lib/voice-speech";

// Start only after the note is admitted. Session setup carries no member
// audio, prompt or speculative response. Each serial script is independent
// (conversation: none) and must match its completed transcript before use.
export function prepareNoteSpeech(
  profile: string,
  preset: VoicePreset,
  speed: number,
  signal: AbortSignal,
  onReady: () => void,
  connect = realtimeConnection,
) {
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const idle = new AbortController();
  const expire = setTimeout(() => idle.abort(), 12_000);
  expire.unref();
  const close = () => {
    clearTimeout(expire);
    controller.abort();
  };
  lifetime.addEventListener("abort", () => clearTimeout(expire), { once: true });
  const open = (stop: AbortSignal) => connect(stop, preset, speed, profile, { outputOnly: true });
  let link: RealtimeConnection | undefined;
  let rejected: SpeechFailure | undefined;
  const pending = open(AbortSignal.any([lifetime, idle.signal]))
    .then((session) => {
      link = session;
      if (link.available()) onReady();
    })
    .catch((error) => {
      // Expired or interrupted setup carried no script. Never work around
      // an explicit rejection by opening a second connection.
      const failure = speechFailure(error);
      if (!idle.signal.aborted && !failure.retryable && failure.reason !== "timeout") rejected = failure;
    });

  const synthesize: typeof openAISpeech = async (text, voice, deadline, rate, owner, marks) => {
    lifetime.throwIfAborted();
    deadline.throwIfAborted();
    if (voice !== preset || rate !== speed || owner !== profile) throw new Error("Note voice changed");
    deadline.addEventListener("abort", close, { once: true });
    try {
      await pending;
      clearTimeout(expire);
      deadline.throwIfAborted();
      lifetime.throwIfAborted();
      if (rejected) throw rejected;
      if (!link?.available()) {
        const reason = link?.disconnected.reason;
        if (reason instanceof SpeechFailure && !reason.retryable && reason.reason !== "timeout") throw reason;
        link = await open(lifetime);
      }
      deadline.throwIfAborted();
      return await link.speakVerifiedText(text, undefined, marks);
    } catch (error) {
      // A completed mismatch has no pending events. Retire a broken
      // transport before any subsequent independent script.
      if (
        error instanceof SpeechFailure &&
        (error.reason === "provider_unavailable" || error.reason === "disconnected")
      )
        link?.close();
      throw error;
    } finally {
      deadline.removeEventListener("abort", close);
    }
  };
  return { synthesize, close };
}

// Return an offset in the original cumulative text. Only the opening gets
// an extra cut. Batch later sentences so a fast stream won't create one
// synthesis request for every pause.
export function noteSpeechBoundary(text: string, opening: boolean, final: boolean) {
  if (opening) {
    // A whole answer that's already short needs only one rendition.
    if (final && text.length <= 120 && (text.match(/\S+/gu)?.length ?? 0) <= 10) return text.length;
    // Only use a strong pause after a substantial lead, never a list comma,
    // an introductory clause or punctuation inside a quotation.
    const pause = /,(?=\s+(?:so|but|which|yet|because)\s+\S)|;(?=\s+\S)/iu.exec(text);
    if (pause) {
      const lead = text.slice(0, pause.index);
      const words = lead.match(/\S+/gu)?.length ?? 0;
      if (
        words >= 5 &&
        words <= 12 &&
        !/[.,:;!?"“”()[\]…]/u.test(lead) &&
        !/^\s*(?:if|when|while|as|although|though|unless|before|after|because|since|until|once|even)\b/iu.test(
          lead,
        )
      )
        return pause.index + 1;
    }
  } else if (final) return text.length;

  let last = 0;
  for (const match of text.matchAll(/[.!?]+["'”’)\]]*(?=\s|$)/gu)) {
    const end = match.index + match[0].length;
    const prefix = text.slice(0, end);
    // A closing quote or bracket can arrive in the next chunk. Keep it
    // with the sentence without delaying ordinary unquoted answers.
    if (!final && end === text.length && /[.!?]$/u.test(prefix) && /["“‘(\[]|(?:^|\s)'/u.test(prefix)) continue;
    // An arriving chunk can end at "3." in "3.14", "Dr." or "U.S.".
    if (
      match[0].startsWith("..") ||
      (!final && end === text.length && /\d\.$/u.test(prefix)) ||
      /(?:^|\s)(?:(?:\p{L}\.)+|(?:mr|mrs|ms|dr|prof|jr|sr|mt|st|no|vs|etc)\.)$/iu.test(prefix)
    )
      continue;
    if (opening) return end;
    last = end;
  }
  return final ? text.length : last;
}

// Keep each verified rendition short so playback can begin while the text reply is still arriving.
function speechPhrases(text: string) {
  const phrases: string[] = [];
  let words: string[] = [],
    length = 0;
  for (const word of text.match(/\S+/gu) ?? []) {
    if (word.length > 180) throw new SpeechFailure("invalid_script");
    if (words.length && (words.length === 24 || length + word.length + 1 > 180)) {
      phrases.push(words.join(" "));
      words = [];
      length = 0;
    }
    words.push(word);
    length += word.length + (words.length > 1 ? 1 : 0);
  }
  if (words.length) phrases.push(words.join(" "));
  return phrases;
}

function checkedAudio(pcm: Buffer | null) {
  if (!pcm) throw new SpeechFailure("transcript_mismatch");
  if (!pcm.length) throw new SpeechFailure("missing_audio");
  if (pcm.length % 2 || pcm.length > PCM_REPLY_MAX) throw new SpeechFailure("invalid_audio");
  return pcm;
}

// One budget spans every segment of a note. Only synthesis runs inside
// this boundary. It has no access to decisions, tools or the audio writer.
export function noteSpeechReader(
  onRecovery?: (stage: "note_tts_retry" | "note_tts_recovered", error: SpeechFailure) => void,
) {
  let phrase = 0,
    attempt = 0,
    retried = false;
  return {
    get position() {
      return { phrase, attempt };
    },
    async read(
      synthesize: (stop: AbortSignal) => Promise<Buffer | null>,
      signal: AbortSignal,
      launch: boolean,
    ) {
      phrase++;
      attempt = 1;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(launch ? 1800 : 22_000)]);
      async function verified(stop: AbortSignal) {
        stop.throwIfAborted();
        const pcm = await synthesize(stop).catch((error) => {
          throw stop.aborted ? stop.reason : error;
        });
        stop.throwIfAborted();
        return checkedAudio(pcm);
      }
      try {
        return await verified(deadline);
      } catch (error) {
        deadline.throwIfAborted();
        const failure = speechFailure(error);
        if (launch || retried || !failure.retryable) throw failure;
        retried = true;
        onRecovery?.("note_tts_retry", failure);
        attempt = 2;
        const pcm = await verified(AbortSignal.any([deadline, AbortSignal.timeout(5000)]));
        onRecovery?.("note_tts_recovered", failure);
        return pcm;
      }
    },
  };
}

export async function renderNoteSpeech(
  text: string,
  voice: VoicePreset,
  signal: AbortSignal,
  speed: number,
  deliver: (frame: Buffer) => Promise<void>,
  profile: string,
  synthesize = openAISpeech,
  {
    reader = noteSpeechReader(),
    launch = false,
    projectReceipt = false,
    onCached,
  }: {
    reader?: ReturnType<typeof noteSpeechReader>;
    launch?: boolean;
    projectReceipt?: boolean;
    onCached?: () => void;
  } = {},
) {
  for (const phrase of speechPhrases(text)) {
    signal.throwIfAborted();
    // Punctuation and trailing emoji can arrive after a sentence has
    // already played. There are no words to verify in such a fragment.
    if (!spokenWords(phrase)) continue;
    const read = () => reader.read((stop) => synthesize(phrase, voice, stop, speed, profile), signal, launch);
    let pcm: Buffer;
    const program =
      launch &&
      phrase === text &&
      (["sammy_hoops", "sammy_swims"] as const).find((id) => launchCue(id) === phrase);
    if (program) {
      pcm = await renderLaunchCue(program, { profile, mode: "managed", voice, speed }, signal, read);
    } else if (projectReceipt && text === spokenProjectReceipt && phrase === text) {
      let cached = true;
      pcm = await renderProjectReceipt({ profile, mode: "managed", voice, speed }, signal, () => {
        cached = false;
        return read();
      });
      if (cached) {
        checkedAudio(pcm);
        onCached?.();
      }
    } else pcm = await read();
    for (let start = 0; start < pcm.length; start += 1280) {
      signal.throwIfAborted();
      await deliver(pcm.subarray(start, start + 1280));
    }
  }
}
