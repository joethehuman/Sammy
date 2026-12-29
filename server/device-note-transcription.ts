import WebSocket from "ws";
import { familyQuestion } from "../lib/family-policy";
import { liveNoteModel as model, openAITranscription } from "../lib/openai-config";
import { upstreamPcm } from "../lib/realtime-conversation";
import { recordProviderUsage } from "../lib/usage-meter";

const endpoint = "wss://api.openai.com/v1/realtime?intent=transcription";
const completed = "conversation.item.input_audio_transcription.completed";
const failed = "conversation.item.input_audio_transcription.failed";
const delta = "conversation.item.input_audio_transcription.delta";
const frameBytes = 640; // 20 ms of handheld PCM16 at 16 kHz

type Result = { transcript: string | null } | { fallback: string };
type Mark = (event: "transcription_ready" | "transcription_delta" | "transcription_commit") => void;

// One input-only session per reserved note. The button is the sole turn boundary.
// Never forward partial words to the conversation, decision model, speech or logs.
export function openNoteTranscription(profile: string, signal: AbortSignal, mark: Mark) {
  if (!process.env.OPENAI_API_KEY || signal.aborted || process.env.SAMMY_NOTE_TRANSCRIPTION !== "live") return;

  const ws = new WebSocket(endpoint, {
    headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY },
    handshakeTimeout: 4000,
    maxPayload: 131072,
    perMessageDeflate: false,
  });
  let resolve!: (value: Result) => void;
  const result = new Promise<Result>((done) => {
    resolve = done;
  });
  let timer = setTimeout(() => end({ fallback: "setup_timeout" }), 5000);
  timer.unref();
  let ready = false,
    committed = false,
    closed = false,
    heard = false;
  let item: string | undefined;
  let final: { id: string; text: string; seconds?: number } | undefined;
  let audioBytes = 0;
  const pending: Buffer[] = [];
  let carry: Buffer = Buffer.alloc(0);

  function cancel() {
    end({ fallback: "cancelled" });
  }
  function end(value: Result) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    pending.length = 0;
    carry = Buffer.alloc(0);
    ws.terminate();
    // Interrupted transfers can incur usage too. Estimate from audio submitted
    // to this socket only when the service did not report a matched duration.
    if (audioBytes) {
      const reported = item && final?.id === item ? final.seconds : undefined;
      const seconds = reported && Number.isFinite(reported) && reported > 0 ? reported : audioBytes / 48000;
      recordProviderUsage(profile, "openai", model, { type: "duration", seconds }, item);
    }
    resolve(value);
  }
  function send(event: object) {
    if (closed) return false;
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 256_000) {
      end({ fallback: "stream_blocked" });
      return false;
    }
    try {
      ws.send(JSON.stringify(event));
      return true;
    } catch {
      end({ fallback: "write_failed" });
      return false;
    }
  }
  function push(pcm: Buffer, flush = false) {
    if (closed) return;
    if (!ready) {
      pending.push(pcm);
      return;
    }
    const block = carry.length ? Buffer.concat([carry, pcm]) : pcm;
    // Resampling from 16 to 24 kHz needs a lookahead sample. Align on
    // pairs and keep 20 ms so the final append isn't just one sample.
    if (!flush && block.length < 2 * frameBytes) {
      carry = block;
      return;
    }
    const bytes = flush ? block.length : Math.floor((block.length - frameBytes) / 4) * 4;
    carry = block.subarray(bytes);
    const samples = Math.floor((bytes / 2) * 1.5);
    const audio = upstreamPcm(block.subarray(0, bytes + 2)).subarray(0, samples * 2);
    if (send({ type: "input_audio_buffer.append", audio: audio.toString("base64") }))
      audioBytes += audio.length;
  }

  signal.addEventListener("abort", cancel, { once: true });
  ws.on("error", () => end({ fallback: "socket_error" }));
  ws.once("close", () => end({ fallback: "socket_closed" }));
  ws.once("unexpected-response", (_request, response) => {
    response.destroy();
    end({ fallback: "handshake_" + response.statusCode });
  });
  ws.once("open", () =>
    send({
      type: "session.update",
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            turn_detection: null,
            transcription: { model, keywords: openAITranscription.keywords, delay: "low" },
          },
        },
      },
    }),
  );
  ws.on("message", (data, binary) => {
    if (closed) return;
    try {
      if (binary) throw new Error();
      const event = JSON.parse(data.toString());
      if (event.type === "error") {
        const code = event.error?.code;
        const limited = code === "rate_limit_exceeded" || code === "insufficient_quota";
        return end({ fallback: limited ? code : "provider_error" });
      }
      if (event.type === "session.updated") {
        const input = event.session?.audio?.input;
        if (
          ready ||
          event.session?.type !== "transcription" ||
          input?.turn_detection != null ||
          input?.format?.type !== "audio/pcm" ||
          input.format.rate !== 24000 ||
          input?.transcription?.model !== model
        )
          return end({ fallback: "session_mismatch" });
        clearTimeout(timer);
        ready = true;
        mark("transcription_ready");
        for (const pcm of pending) push(pcm);
        pending.length = 0;
        return;
      }
      if (event.type === delta) {
        if (!heard && event.delta) {
          heard = true;
          mark("transcription_delta");
        }
        return;
      }
      if (event.type !== "input_audio_buffer.committed" && event.type !== completed && event.type !== failed)
        return;
      const id = event.item_id;
      if (
        !committed ||
        typeof id !== "string" ||
        !id ||
        id.length > 160 ||
        (event.content_index !== undefined && event.content_index !== 0)
      )
        throw new Error();
      if (event.type === failed) return end({ fallback: "transcription_failed" });
      if (event.type === "input_audio_buffer.committed") {
        if (item) throw new Error();
        item = id;
      } else {
        if (final || typeof event.transcript !== "string") throw new Error();
        final = { id, text: event.transcript, seconds: event.usage?.seconds };
      }
      // A completion can precede the commit acknowledgement.
      if (item && final) {
        if (item !== final.id) throw new Error();
        end({ transcript: familyQuestion(final.text) });
      }
    } catch {
      end({ fallback: "invalid_event" });
    }
  });

  return {
    append(pcm: Buffer) {
      if (!committed) push(pcm);
    },
    finish() {
      if (closed || committed) return result;
      if (!ready) {
        // Very short notes and slow handshakes should not pay a second setup wait.
        end({ fallback: "not_ready" });
        return result;
      }
      push(Buffer.alloc(0), true);
      committed = true;
      if (send({ type: "input_audio_buffer.commit" })) {
        mark("transcription_commit");
        timer = setTimeout(() => end({ fallback: "final_timeout" }), 5000);
        timer.unref();
      }
      return result;
    },
    cancel,
  };
}
