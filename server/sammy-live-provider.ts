import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import type { liveStartup } from "../lib/handheld/live-startup";
export type Speaker = "user" | "assistant";
export type LiveClose = { reason: string; code: number; ready: boolean; retryable: boolean; status?: number };
export type LiveCallbacks = {
  ready(): void;
  socketOpened?(): void;
  audio(pcm: Buffer): void;
  transcript(speaker: Speaker, text: string, startMs: number, endMs: number, source?: string): void;
  delegate(id: string, offset: number): void;
  usage?(seconds: number, confirmed: boolean): void;
  closed(detail: LiveClose): void;
};

// One primary media socket carries our mono 16 kHz device PCM unchanged.
export function connectLive(
  start: ReturnType<typeof liveStartup>,
  callbacks: LiveCallbacks,
  profileId: string,
  connect = () =>
    new WebSocket("wss://api.openai.com/v1/live/sessions", {
      headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY, "OpenAI-Safety-Identifier": profileId },
      handshakeTimeout: 8000,
      maxPayload: 1_048_576,
      perMessageDeflate: false,
    }),
) {
  const socket = connect();
  let ready = false,
    startSent = false,
    closing = false,
    finalUsage = false,
    seconds = 0;
  let reason = "socket_closed",
    status: number | undefined;
  const optionalContextEvents = new Set<string>();
  const transcripts = new Set<string>();
  let completed!: () => void;
  const done = new Promise<void>((resolve) => {
    completed = resolve;
  });
  const timeout = setTimeout(() => terminate("startup_timeout"), 12_000);
  let closeTimeout: NodeJS.Timeout | undefined;
  function terminate(cause: string) {
    reason = cause;
    socket.terminate();
  }
  function safeCode(value: unknown, fallback: string) {
    return typeof value === "string" && /^[a-z_0-9]{1,80}$/i.test(value) ? value : fallback;
  }
  const maxUplinkBytes = 128_000;
  function command(event: Record<string, unknown>) {
    if (socket.readyState !== WebSocket.OPEN) return terminate("socket_unavailable");
    if (socket.bufferedAmount > maxUplinkBytes) return terminate("uplink_backpressure");
    socket.send(JSON.stringify(event));
  }
  function append(type: string, content: string, id: string | null) {
    if (ready && !closing) command({ type, event_id: randomUUID(), delegation_id: id, content });
  }
  socket.once("open", () => {
    startSent = true;
    command(start);
    callbacks.socketOpened?.();
  });
  socket.on("message", (data, binary) => {
    try {
      if (binary) return terminate("unexpected_binary");
      const event = JSON.parse(data.toString());
      if (event.type === "session.usage.updated" || event.type === "session.closed") {
        if (Number.isFinite(event.usage?.seconds) && event.usage.seconds >= 0) {
          seconds = event.usage.seconds;
          finalUsage = event.type === "session.closed";
        }
        if (event.type === "session.closed") {
          reason = safeCode(event.reason, "session_closed");
          socket.close();
        }
        return;
      }
      if (
        closing &&
        !["session.input_transcript.delta", "session.output_transcript.delta"].includes(event.type)
      )
        return;
      if (event.type === "error") {
        const code = safeCode(event.error?.code, "provider_error");
        console.warn(
          JSON.stringify({
            source: "device_live",
            provider: "openai",
            model: "gpt-live-1.1",
            route: "direct",
            stage: ready ? "live_session" : "live_start",
            code,
          }),
        );
        const rejected = event.error?.client_event_id;
        if (
          ready &&
          rejected &&
          optionalContextEvents.delete(rejected) &&
          /^invalid_(?:request|value|parameter|event)$/.test(code)
        )
          return;
        return terminate(code);
      }
      if (event.type === "session.started" && !ready) {
        ready = true;
        clearTimeout(timeout);
        callbacks.ready();
        return;
      }
      if (!ready) return;
      switch (event.type) {
        case "session.thinking.appended":
          optionalContextEvents.delete(event.client_event_id);
          break;
        case "session.output_audio.delta": {
          if (typeof event.delta !== "string") return terminate("malformed_audio");
          const bytes = Buffer.from(event.delta, "base64");
          if (bytes.length % 2) return terminate("malformed_audio");
          if (bytes.length) callbacks.audio(bytes);
          break;
        }
        case "session.input_transcript.delta":
        case "session.output_transcript.delta": {
          if (
            typeof event.delta !== "string" ||
            !Number.isFinite(event.start_ms) ||
            !Number.isFinite(event.end_ms) ||
            event.start_ms < 0 ||
            event.end_ms < event.start_ms
          ) {
            console.warn(
              JSON.stringify({ source: "device_live", stage: "live_session", code: "malformed_transcript" }),
            );
            break;
          }
          // A retransmitted event has the same identity. Two equal words
          // with different identities are still two words.
          if (typeof event.event_id === "string" && event.event_id.length <= 256) {
            if (transcripts.has(event.event_id)) break;
            if (transcripts.size >= 512) transcripts.delete(transcripts.values().next().value!);
            transcripts.add(event.event_id);
          }
          const input = event.type === "session.input_transcript.delta";
          callbacks.transcript(input ? "user" : "assistant", event.delta, event.start_ms, event.end_ms);
          break;
        }
        case "session.delegation.created":
          if (typeof event.delegation?.id === "string" && event.delegation.id.length <= 256) {
            // Cancel Live's automatic acknowledgement before waiting for
            // final words. It can still speak independently, so keep the
            // application's playback and verified-result checks.
            const eventId = randomUUID();
            optionalContextEvents.add(eventId);
            command({
              type: "session.thinking.append",
              event_id: eventId,
              delegation_id: event.delegation.id,
              content: "",
            });
            callbacks.delegate(event.delegation.id, Number(event.offset_ms));
          }
          break;
      }
    } catch {
      terminate("invalid_event");
    }
  });
  socket.once("unexpected-response", (_request, response) => {
    status = response.statusCode;
    console.warn(
      JSON.stringify({
        source: "device_live",
        provider: "openai",
        model: "gpt-live-1.1",
        route: "direct",
        stage: "live_handshake",
        status: response.statusCode,
      }),
    );
    response.destroy();
    terminate("handshake_http_error");
  });
  socket.once("error", (error) => {
    if (reason === "socket_closed") terminate(safeCode((error as NodeJS.ErrnoException).code, "socket_error"));
  });
  socket.once("close", (code) => {
    clearTimeout(timeout);
    clearTimeout(closeTimeout);
    if (ready) callbacks.usage?.(seconds, finalUsage);
    completed();
    callbacks.closed({
      reason,
      code,
      ready,
      status,
      retryable: !closing && !startSent && (status === undefined || status >= 500),
    });
  });
  return {
    audio(bytes: Buffer) {
      if (ready && !closing) command({ type: "session.input_audio.append", audio: bytes.toString("base64") });
    },
    result: (id: string | null, content: string) => append("session.commentary.append", content, id),
    context(content: string, required = false) {
      if (!ready || closing) return;
      // Leave room for the hint and its envelope without crowding out audio.
      if (!required && socket.bufferedAmount + 1024 > maxUplinkBytes) return;
      const eventId = randomUUID();
      // A rejected permission or profile change ends the call to avoid using stale context.
      if (!required) optionalContextEvents.add(eventId);
      command({ type: "session.thinking.append", event_id: eventId, delegation_id: null, content });
    },
    close() {
      if (closing) return done;
      closing = true;
      if (ready && socket.readyState === WebSocket.OPEN) {
        command({ type: "session.close", event_id: randomUUID() });
        closeTimeout = setTimeout(() => terminate("finalization_timeout"), 3000);
      } else socket.terminate();
      return done;
    },
  };
}
