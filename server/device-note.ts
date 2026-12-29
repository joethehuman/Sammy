import { randomUUID } from "node:crypto";
import { DeviceRequestBusy, reserveDeviceNote, submitDeviceNote } from "../lib/device-conversation";
import { hasPcmSignal, PCM_CLIP_MIN, validPcmClip } from "../lib/voice-speech";
import { cancelVoice } from "../lib/voice-turn";
import { dictationMaxBytes } from "../lib/dictation";
import { transcribeRecording } from "../lib/openai-dictation";
import { liveNoteModel, openAITranscription, openAIVoiceModel } from "../lib/openai-config";
import { speechFailure, type SpeechFailure } from "../lib/realtime-speech-error";
import { openNoteTranscription } from "./device-note-transcription";
import {
  noteSpeechBoundary,
  noteSpeechReader,
  prepareNoteSpeech,
  renderNoteSpeech,
} from "./device-note-speech";
import type { openAISpeech } from "../lib/openai-speech";
import type { VoicePreset } from "../lib/voice-presets";
import { launchCue, type DeviceProgram, type GameContext } from "../lib/handheld/device-games";
import type { DevicePlayback } from "./device-playback";

export type DeviceActionIO = {
  mediaFlow?: boolean;
  hash: Buffer;
  id: string;
  profile: string;
  voice: VoicePreset;
  speed: number;
  event(type: string, detail?: object): void;
  trace?(event: string, metrics?: Record<string, string | number>): void;
  uplinkStats?(): { format: string; bytes: number };
  deviceAudioStats?(): {
    frames: number;
    bytes: number;
    wireBytes?: number;
    backpressureMs?: number;
    maxSocketBacklog?: number;
  };
  playback: DevicePlayback;
  quiet?: AbortSignal;
  // Gateway-only guard. Keep revocation data out of model and speech inputs.
  confirmAccess?(): Promise<boolean>;
  // Present only for an explicit profile opt-in at the start of a recording.
  noteStream?: AbortSignal;
  device?: {
    games: GameContext;
    startQuestions?: boolean;
    earlyGreeting?: boolean;
    workState?: boolean;
    endAfterPlayback?: boolean;
  };
  finish(reason?: string): void;
};

export const DEVICE_NOTE_MAX_BYTES = dictationMaxBytes;
const DEVICE_NOTE_UPLOAD_MS = 105_000;

const services = { reserveDeviceNote, submitDeviceNote, cancelVoice, transcribeRecording, renderNoteSpeech };
type NoteServices = typeof services & {
  openNoteTranscription?: typeof openNoteTranscription;
  prepareNoteSpeech?: typeof prepareNoteSpeech;
};
export function deviceNote(
  io: DeviceActionIO,
  api: NoteServices = { ...services, openNoteTranscription, prepareNoteSpeech },
) {
  const capture = new AbortController();
  const speech = new AbortController();
  const reservation = api.reserveDeviceNote(io.hash, io.id);
  const started = performance.now();
  function report(stage: string, bytes: number, reason?: string, metrics?: Record<string, number | string>) {
    const log = stage === "note_tts" ? console.warn : console.info;
    log(
      JSON.stringify({
        source: "device_note",
        noteId: io.id,
        stage,
        durationMs: bytes / 32,
        elapsedMs: Math.round(performance.now() - started),
        reason,
        ...metrics,
      }),
    );
  }
  report("capture_started", 0);
  let bytes = 0,
    sent = false,
    submitted = false,
    delivered = false;
  const chunks: Buffer[] = [];
  let reserved = false,
    voiced = false,
    attempted = false;
  let live: ReturnType<typeof openNoteTranscription>;
  const route = { provider: "openai", route: "direct", model: liveNoteModel };
  function startTranscription() {
    if (
      attempted ||
      !reserved ||
      !voiced ||
      bytes < PCM_CLIP_MIN ||
      sent ||
      capture.signal.aborted ||
      io.quiet?.aborted ||
      !io.noteStream ||
      io.noteStream.aborted ||
      !api.openNoteTranscription
    )
      return;
    attempted = true;
    // The first voiced sample can arrive long after the key went down.
    if (io.confirmAccess) {
      void io
        .confirmAccess()
        .then((ok) => {
          if (ok) openStream();
        })
        .catch(() => io.finish("note_unavailable"));
    } else openStream();
  }
  function openStream() {
    if (sent || capture.signal.aborted || io.quiet?.aborted || !io.noteStream || io.noteStream.aborted) return;
    try {
      const streaming = AbortSignal.any([capture.signal, io.noteStream]);
      live = api.openNoteTranscription?.(io.profile, streaming, (stage) =>
        report(stage, bytes, undefined, route),
      );
    } catch {
      report("transcription_fallback", bytes, "setup_failed", route);
    }
    // Some of the first word can arrive while the binding is being reserved.
    if (live) for (const frame of chunks) live.append(frame);
  }
  const deadline = setTimeout(() => io.finish("note_timeout"), DEVICE_NOTE_UPLOAD_MS);
  const reply = randomUUID();
  let scheduled = "",
    queue = Promise.resolve();
  let audioUnavailable: "speech" | "playback" | undefined;
  let withdrawn = false,
    sentAudio = false,
    projectReceipt = false;
  let prepared: ReturnType<typeof prepareNoteSpeech> | undefined;
  const writes: Promise<void>[] = [];
  function detach() {
    speech.abort();
    prepared?.close();
    io.playback.stop();
  }
  // A sent recording belongs to the conversation even while transcription
  // is outstanding. Detach speech without cancelling that accepted request.
  io.quiet?.addEventListener(
    "abort",
    () => {
      detach();
      if (!sent) io.finish("quiet_hours");
    },
    { once: true },
  );
  const reader = noteSpeechReader(reportSpeech);
  function reportSpeech(stage: "note_tts" | "note_tts_retry" | "note_tts_recovered", failure: SpeechFailure) {
    report(stage, bytes, failure.reason, {
      ...route,
      model: openAIVoiceModel,
      ...reader.position,
      ...(failure.status && { status: failure.status }),
    });
  }
  function speechFailed(error: unknown) {
    if (speech.signal.aborted || audioUnavailable) return;
    audioUnavailable = "speech";
    reportSpeech("note_tts", speechFailure(error));
    // Drain the verified prefix, even if its final frames are queued.
    // Withdrawal, quiet hours and disconnection can still stop it.
    prepared?.close();
  }
  function stopAudio(reason: "answer_changed" | "write_failed") {
    if (speech.signal.aborted) return;
    audioUnavailable = "playback";
    report("note_playback", bytes, reason);
    detach();
  }
  function schedule(text: string, final: boolean, launch = false) {
    if (speech.signal.aborted) return;
    if (!text.startsWith(scheduled)) return stopAudio("answer_changed");
    if (audioUnavailable) return;
    while (scheduled.length < text.length) {
      const rest = text.slice(scheduled.length);
      const boundary = launch || projectReceipt ? rest.length : noteSpeechBoundary(rest, !scheduled, final);
      if (!boundary) return;
      enqueue(rest.slice(0, boundary), launch);
    }
  }
  function enqueue(segment: string, launch: boolean) {
    if (!scheduled)
      report("first_phrase", bytes, undefined, {
        words: segment.match(/\S+/gu)?.length ?? 0,
        characters: segment.length,
      });
    scheduled += segment;
    queue = queue
      .then(async () => {
        if (!segment.trim() || speech.signal.aborted || audioUnavailable) return;
        if (io.confirmAccess && (!(await io.confirmAccess()) || speech.signal.aborted)) return;
        const read = prepared?.synthesize;
        const synthesize: typeof openAISpeech | undefined =
          read &&
          ((phrase, voice, deadline, rate, profile) =>
            read(phrase, voice, deadline, rate, profile, (marks) => {
              if (!sentAudio)
                report("first_rendition", bytes, undefined, {
                  requestMs: Math.round(marks.requestedAt - started),
                  upstreamPcmMs: Math.round(marks.firstPcmAt - started),
                  verifiedMs: Math.round(marks.verifiedAt - started),
                });
            }));
        await api.renderNoteSpeech(
          segment,
          io.voice,
          speech.signal,
          io.speed,
          async (frame) => {
            if (speech.signal.aborted) return;
            if (!sentAudio && frame.length) {
              sentAudio = true;
              report("first_audio_frame", bytes);
            }
            const written = io.playback.append(reply, frame).catch(() => stopAudio("write_failed"));
            if (!io.mediaFlow) return written;
            // Let the next verified phrase render while at most 1.2 s of this
            // one waits for the paced writer. A review stop still owns the queue.
            writes.push(written);
            if (writes.length > 30) await writes.shift();
          },
          io.profile,
          synthesize,
          { reader, launch, projectReceipt, onCached: () => report("project_receipt_cached", bytes) },
        );
      })
      .catch(speechFailed);
  }
  async function send() {
    if (sent) return;
    sent = true;
    clearTimeout(deadline);
    report("capture_completed", bytes, bytes === DEVICE_NOTE_MAX_BYTES ? "limit" : "released");
    // Admission failures are handled even if the button is still down.
    const status = await reservation.catch(() => undefined);
    if (status !== 201 && status !== 202) return;
    if (status === 202) {
      io.event("note.done");
      io.finish();
      return;
    }
    // An owner can revoke access between the last poll and button release.
    if (io.confirmAccess && !(await io.confirmAccess())) return;
    capture.signal.throwIfAborted();
    const pcm = Buffer.concat(chunks, bytes);
    chunks.length = 0;
    if (!validPcmClip(pcm, DEVICE_NOTE_MAX_BYTES)) {
      pcm.fill(0);
      io.finish("no_speech");
      return;
    }
    let transcript: string | null;
    let model: string = liveNoteModel;
    try {
      // Only a released, complete clip may commit. A failed stream has no
      // authority to act. Fall back once with the same unabridged recording.
      const result = io.noteStream?.aborted ? undefined : await live?.finish();
      capture.signal.throwIfAborted();
      if (result && "transcript" in result && !io.noteStream?.aborted) transcript = result.transcript;
      else {
        if (result && "fallback" in result) report("transcription_fallback", bytes, result.fallback, route);
        if (live && io.confirmAccess && !(await io.confirmAccess())) return;
        capture.signal.throwIfAborted();
        model = openAITranscription.model;
        transcript = await api.transcribeRecording(pcm, io.profile, capture.signal);
      }
    } finally {
      live?.cancel();
      live = undefined;
      pcm.fill(0);
    }
    capture.signal.throwIfAborted();
    if (!transcript) {
      io.finish("no_speech");
      return;
    }
    report("transcribed", bytes, undefined, { ...route, model });
    submitted = true;
    // Once submitted the turn can finish in the thread after a new capture or disconnect.
    let localGame: DeviceProgram | undefined;
    const text = await api.submitDeviceNote(
      io.hash,
      io.id,
      transcript,
      AbortSignal.timeout(180_000),
      schedule,
      () => {
        withdrawn = true;
        detach();
      },
      (game) => {
        // Only on-board programs can run after a one-shot recording.
        if (game.name) localGame = game.name;
      },
      () => {
        report("accepted", bytes);
        io.event("note.accepted");
        if (!speech.signal.aborted && !prepared)
          prepared = api.prepareNoteSpeech?.(io.profile, io.voice, io.speed, speech.signal, () =>
            report("speech_ready", bytes),
          );
      },
      io.device && { available: io.device.games },
      () => io.event("device.schedule.refresh"),
      () => {
        projectReceipt = true;
      },
    );
    if (capture.signal.aborted) return;
    if (!localGame) schedule(text, true);
    else if (!scheduled) schedule(launchCue(localGame), true, true);
    await queue;
    prepared?.close();
    await Promise.all(writes);
    await io.playback.end(reply).catch(() => stopAudio("write_failed"));
    if (capture.signal.aborted) return;
    if (localGame && !withdrawn && !io.quiet?.aborted)
      io.event("device.game", { name: localGame, afterPlayback: true });
    delivered = true;
    if (io.quiet?.aborted) {
      io.finish("quiet_hours");
      return;
    }
    // A changed answer or writer failure says nothing about the voice provider.
    const unavailable =
      audioUnavailable === "speech"
        ? { audio: "unavailable", voiceUnavailable: true }
        : { audio: "unavailable" };
    io.event(
      "note.done",
      withdrawn ? { audio: "removed" } : audioUnavailable && !localGame ? unavailable : undefined,
    );
    io.finish();
  }
  function stop(reason?: string) {
    report("finished", bytes, reason ?? "ended");
    clearTimeout(deadline);
    capture.abort();
    if (!delivered) detach();
    chunks.length = 0;
    if (!submitted)
      return reservation.then((status) => (status === 201 ? api.cancelVoice(io.hash, io.id) : undefined));
  }
  // A failed admission must also settle when a device never sends note.send.
  void reservation
    .then((status) => {
      if (status === 201) {
        reserved = true;
        startTranscription();
      }
      if (status !== 201 && status !== 202 && !capture.signal.aborted) {
        report("admission_failed", bytes, String(status));
        io.finish(status === 409 ? "busy" : "note_unavailable");
      }
    })
    .catch(() => io.finish("note_unavailable"));
  return {
    audio(pcm: Buffer) {
      if (sent || capture.signal.aborted) return;
      if (bytes + pcm.length > DEVICE_NOTE_MAX_BYTES) {
        io.finish("note_too_long");
        return;
      }
      bytes += pcm.length;
      chunks.push(pcm);
      if (live && !io.noteStream?.aborted) live.append(pcm);
      else if (!attempted) {
        voiced ||= hasPcmSignal(pcm);
        startTranscription();
      }
    },
    send: () => {
      void send().catch((error) => io.finish(error instanceof DeviceRequestBusy ? "busy" : "note_unavailable"));
    },
    stop,
    get submitted() {
      return submitted;
    },
  };
}
