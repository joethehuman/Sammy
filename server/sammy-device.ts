import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { DeviceCallAccessExpired, validateCallHandoff } from "../lib/device-conversation";
import { openAIVoices } from "../lib/voice-presets";
import { voiceTokenHash } from "../lib/voice-turn";
import { pairedDevice } from "./family-voice";
import { DEVICE_NOTE_MAX_BYTES, deviceNote, type DeviceActionIO } from "./device-note";
import { deviceCheck } from "./device-check";
import { boardGames } from "../lib/handheld/device-games";
import { deviceCall } from "./device-call";
import { encodeVoiceBlock } from "./voice-adpcm";
import { compressedUplink, decodeDeviceUplink } from "./device-uplink";
import {
  audioAckBytes,
  audioStallMs,
  audioWindowBytes,
  deviceCaptureBudget,
  noteAckBytes,
} from "./device-capture-budget";
import { boardCallMetrics, boardLinkReport, boardNoteTiming, boardUploadMetrics } from "./device-metrics";
import { devicePlayback } from "./device-playback";
import { pcmLevels } from "./voice-levels";

// Check active sessions every five seconds. A blocked query cannot extend
// the last good authorization indefinitely, even during quiet-hour drain.
const bindingPollMs = 5_000;
const accessLifetimeMs = 12_000;
const capabilities = { mediaFlow: 1, noteCodec: compressedUplink };
const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
type Handoff = { id: string; cursor: number };
type Takeover = (socket: WebSocket, hash: Buffer, device: Binding, attempt: Handoff) => boolean;
const sockets = new Map<string, { ws: WebSocket; takeover: Takeover }>();
const settling = new Set<Promise<unknown>>();
let authenticating = 0;
type Binding = NonNullable<Awaited<ReturnType<typeof pairedDevice>>>;
type Action = ReturnType<typeof deviceCall> | ReturnType<typeof deviceNote> | ReturnType<typeof deviceCheck>;
type Active = {
  deviceContextRevision?: number;
  noteStream?: { revision: number; controller: AbortController };
  accessExpiry?: NodeJS.Timeout;
  checkedAt?: number;
  validating?: boolean;
  validationFailures: number;
  quiet: AbortController;
  boundary?: NodeJS.Timeout;
  resumes?: string | null;
  id: string;
  kind: "note" | "call" | "check";
  feedbackVoice?: string;
  compressed: boolean;
  compressedOutput: boolean;
  flow: boolean;
  cursor?: number;
  resumed?: boolean;
  awaitingInput?: boolean;
  uplinkAck: number;
  playbackAck: number;
  playbackSent: number;
  sustained: boolean;
  snapshot: boolean;
  frameSamples: number;
  livePlayout: 0 | 2 | 3;
  device?: DeviceActionIO["device"];
  trace?: DeviceActionIO["trace"];
  wireBytes: number;
  pcmBytes: number;
  pending: Buffer[];
  bytes: number;
  send: boolean;
  action?: Action;
  launchRequested?: string;
  farewell?: boolean;
};
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function settle(work: Promise<unknown>) {
  settling.add(work);
  void work
    .catch(() => console.warn("Device conversation cleanup incomplete"))
    .finally(() => settling.delete(work));
}

const deviceActions = { validate: pairedDevice, note: deviceNote, call: deviceCall };
export function attachDevice(ws: WebSocket, hash: Buffer, binding: Binding, actions = deviceActions): Takeover {
  let active: Active | undefined;
  let trailingMuteUntil = 0;
  // A very short note can finish here before its first DAC event travels back.
  let timingId: string | undefined;
  let lastSeen = Date.now(),
    closed = false;
  const connectedAt = Date.now();
  let lastAudio = 0,
    maxAudioGap = 0,
    transportError = false,
    linkReported = false;
  let bucket = 0,
    windowStart = Date.now(),
    controls = 0,
    starts = 0;
  let actionWindow = Date.now(),
    audioWindow = Date.now();
  let captureBudget = deviceCaptureBudget(performance.now()),
    closing = false;
  function logClose(code: number, reason: string, messageBytes = 0, messagePcmBytes = 0) {
    const now = Date.now();
    // A lost socket cannot deliver the board's final statistics. Record only
    // transport timings and counters, never error text, transcripts or audio.
    console.info(
      JSON.stringify({
        source: "device_gateway",
        event: "socket_close",
        code,
        reason,
        connectionMs: now - connectedAt,
        lastInboundMs: now - lastSeen,
        transportError,
        ...(active && lastAudio && { lastAudioMs: now - lastAudio, maxAudioGapMs: maxAudioGap }),
        action: active?.kind ?? "idle",
        actionId: active?.id,
        wireBytes: active?.wireBytes ?? 0,
        pcmBytes: active?.pcmBytes ?? 0,
        messageBytes,
        messagePcmBytes,
        captureBudgetBytes: captureBudget.remaining,
        controls,
        starts,
      }),
    );
  }
  function reject(code: number, reason: string, messageBytes = 0, messagePcmBytes = 0) {
    if (closing) return;
    closing = true;
    logClose(code, reason, messageBytes, messagePcmBytes);
    if (active) finish(active, reason);
    ws.close(code, reason);
  }
  function json(type: string, extra: object = {}) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...extra }));
  }
  function finish(slot: Active, reason?: string) {
    if (slot !== active) return;
    if (
      slot.farewell &&
      (reason === "disconnected" || reason === "playback_overrun" || reason === "playback_unavailable")
    )
      reason = "ended";
    if (slot.farewell && slot.flow) trailingMuteUntil = Date.now() + 1000;
    // A transport loss can end the call without any board receipt.
    if (slot.kind === "call" && slot.launchRequested)
      slot.trace?.("game_unconfirmed", { program: slot.launchRequested });
    clearTimeout(slot.boundary);
    clearTimeout(slot.accessExpiry);
    if (slot.action) settle(Promise.resolve(slot.action.stop(reason)));
    if (reason === "quiet_hours") json("error", { id: slot.id, reason, until: slot.resumes });
    else if (
      reason &&
      reason !== "ended" &&
      reason !== "cancelled" &&
      reason !== "superseded" &&
      reason !== "response_removed" &&
      reason !== "check_complete"
    ) {
      // A just-changed voice can be newer than the board's offline cache.
      const feedbackVoice =
        reason === "no_speech" || reason === "call_unavailable" ? slot.feedbackVoice : undefined;
      json("error", { id: slot.id, reason, feedbackVoice });
    }
    if (slot.kind !== "note") json("call.ended", { id: slot.id, reason: reason ?? "ended" });
    active = undefined;
  }
  async function validate() {
    const device = await actions.validate(hash);
    if (
      !device ||
      device.binding !== binding.binding ||
      device.profile !== binding.profile ||
      device.conversationId !== binding.conversationId
    )
      throw new DeviceCallAccessExpired("Device unavailable");
    return device;
  }
  function applyBinding(slot: Active, device: Binding, checkedAt: number) {
    if (active !== slot) return;
    if (slot.kind !== "check" && slot.deviceContextRevision !== device.deviceContextRevision) {
      finish(slot, "context_changed");
      return;
    }
    // Withdrawal ends the optional stream for this recording. Re-enabling
    // the profile can authorize a new recording only.
    if (slot.noteStream && (!device.streamNotes || slot.noteStream.revision !== device.noteStreamRevision))
      slot.noteStream.controller.abort();
    // A poll and a just-in-time check can resolve out of order. Only the
    // newest successful read can reschedule the quiet window or deadline.
    if (slot.checkedAt !== undefined && checkedAt < slot.checkedAt) return;
    slot.checkedAt = checkedAt;
    slot.validationFailures = 0;
    // Anchor the deadline to the start of the read. A slow response cannot
    // renew a call for an additional full interval using a stale snapshot.
    const remaining = accessLifetimeMs - (performance.now() - checkedAt);
    if (remaining <= 0) {
      finish(slot, "device_unavailable");
      return;
    }
    clearTimeout(slot.accessExpiry);
    slot.accessExpiry = setTimeout(() => finish(slot, "device_unavailable"), remaining);
    scheduleQuiet(slot, device);
  }
  function scheduleQuiet(slot: Active, device: Binding) {
    clearTimeout(slot.boundary);
    if (slot.quiet.signal.aborted) return;
    slot.resumes = device.resumes;
    if (device.quiet) {
      if (!slot.action || slot.kind === "check") {
        finish(slot, "quiet_hours");
        return;
      }
      json("call.closing", { id: slot.id, reason: "quiet_hours", until: device.resumes });
      slot.quiet.abort();
    } else if (device.quietChange) {
      slot.boundary = setTimeout(
        () => {
          // Re-read the binding as the parent may have changed the schedule.
          void confirmAccess(slot);
        },
        Math.max(100, device.quietChange - Date.now() + 10),
      );
    }
  }
  async function confirmAccess(slot: Active) {
    if (active !== slot) return false;
    const checkedAt = performance.now();
    try {
      applyBinding(slot, await validate(), checkedAt);
    } catch {
      finish(slot, "device_unavailable");
    }
    return active === slot;
  }
  async function start(slot: Active) {
    const checkedAt = performance.now();
    const device = await validate();
    if (active !== slot || closed) return;
    slot.deviceContextRevision = device.deviceContextRevision;
    if (slot.kind === "note" && device.streamNotes)
      slot.noteStream = { revision: device.noteStreamRevision, controller: new AbortController() };
    applyBinding(slot, device, checkedAt);
    if (active !== slot) return;
    if (slot.kind !== "check") slot.feedbackVoice = openAIVoices[device.voice];
    const trace = slot.trace;
    trace?.("binding_validated");
    const event = (type: string, detail?: object) => {
      if (active !== slot) return;
      if (type === "call.closing" && detail && "reason" in detail && detail.reason === "farewell")
        slot.farewell = true;
      const codec =
        type === "call.ready"
          ? {
              ...(slot.compressed ? { uplink: compressedUplink } : {}),
              ...(slot.flow ? { mediaFlow: 1 } : {}),
              ...(slot.compressedOutput ? { downlink: compressedUplink } : {}),
              ...(slot.sustained ? { checkVersion: 2 } : {}),
              ...(slot.snapshot ? { checkSnapshot: true } : {}),
              ...(slot.frameSamples === 1280 ? { downlinkFrameSamples: 1280 } : {}),
              ...(slot.livePlayout ? { livePlayout: slot.livePlayout } : {}),
              ...(slot.livePlayout === 3 && !slot.compressedOutput ? { downlink: "pcm16" } : {}),
            }
          : undefined;
      const transport = type === "check.result" && slot.compressed ? { wireBytes: slot.wireBytes } : undefined;
      if (type === "device.game" && detail && "name" in detail && typeof detail.name === "string") {
        slot.launchRequested = detail.name;
        trace?.("game_command_sent", { program: detail.name });
      }
      // Count all application output after call.ready. A resumed connection
      // must have consumed it all. No reply or command is ever retransmitted.
      if (slot.flow && type === "call.ready") slot.cursor = 0;
      else if (slot.cursor !== undefined) slot.cursor++;
      json(type, { id: slot.id, ...codec, ...transport, ...detail });
    };
    const deviceAudio = { frames: 0, bytes: 0, wireBytes: 0, backpressureMs: 0, maxSocketBacklog: 0 };
    let outputReportAt = 0,
      voicedFrameSent = false;
    const playback = devicePlayback(
      (type, replyId) => {
        trace?.(type, { replyId });
        if (type === "reply.start") voicedFrameSent = false;
        if (slot.flow && slot.kind === "call") slot.awaitingInput = type === "reply.end";
        event(type, { replyId });
      },
      async (frame, signal) => {
        if (active !== slot || ws.readyState !== WebSocket.OPEN || signal.aborted) return;
        deviceAudio.maxSocketBacklog = Math.max(deviceAudio.maxSocketBacklog, ws.bufferedAmount);
        // A TCP buffer can absorb a whole reply while the radio is stalled.
        // Also bound the audio between this process and the actual speaker.
        const full = () => slot.flow && slot.playbackSent + frame.length - slot.playbackAck > audioWindowBytes;
        if (ws.bufferedAmount > 8192 || full()) {
          if (!slot.compressedOutput && slot.livePlayout !== 3) {
            finish(slot, "playback_overrun");
            return;
          }
          const began = performance.now();
          while (
            (ws.bufferedAmount > 4096 || full()) &&
            active === slot &&
            ws.readyState === WebSocket.OPEN &&
            !signal.aborted
          ) {
            if (performance.now() - began > (slot.flow ? audioStallMs : 2000)) {
              finish(slot, "playback_overrun");
              return;
            }
            await sleep(10, undefined, { signal });
          }
          deviceAudio.backpressureMs += Math.round(performance.now() - began);
        }
        if (active !== slot || ws.readyState !== WebSocket.OPEN || signal.aborted) return;
        const packet = slot.compressedOutput ? encodeVoiceBlock(frame) : frame;
        if (slot.kind === "note" && slot.flow && !slot.playbackSent) timingId = slot.id;
        ws.send(packet);
        slot.playbackSent += frame.length;
        if (slot.cursor !== undefined) slot.cursor++;
        deviceAudio.wireBytes += packet.length;
        deviceAudio.frames++;
        deviceAudio.bytes += frame.length;
        const now = performance.now();
        if (trace && (!voicedFrameSent || now >= outputReportAt)) {
          const levels = pcmLevels(frame);
          const metrics = { sentMs: deviceAudio.bytes / 32, socketBytes: ws.bufferedAmount, ...levels };
          if (now >= outputReportAt) {
            outputReportAt = now + 500;
            trace(deviceAudio.frames === 1 ? "first_gateway_frame" : "gateway_frame", metrics);
          }
          if (!voicedFrameSent && levels.rms > 40) {
            voicedFrameSent = true;
            trace("first_gateway_voice", metrics);
          }
        }
      },
      {
        leadMs: slot.livePlayout === 3 ? 800 : slot.compressedOutput ? (slot.livePlayout ? 640 : 960) : 0,
        frameSamples: slot.frameSamples,
        fixedFrames: slot.livePlayout === 3,
      },
    );
    const io: DeviceActionIO = {
      id: slot.id,
      hash,
      mediaFlow: slot.flow,
      quiet: slot.quiet.signal,
      profile: device.profile,
      voice: device.voice,
      speed: device.speed,
      confirmAccess: () => confirmAccess(slot),
      noteStream: slot.noteStream?.controller.signal,
      playback,
      event,
      trace,
      device: slot.device,
      deviceAudioStats: () => deviceAudio,
      uplinkStats: () => ({ format: slot.compressed ? compressedUplink : "pcm16", bytes: slot.wireBytes }),
      finish: (reason) => finish(slot, reason),
    };
    slot.action =
      slot.kind === "note"
        ? actions.note(io)
        : slot.kind === "check"
          ? deviceCheck(io, slot.sustained, slot.snapshot)
          : actions.call(io);
    for (const frame of slot.pending) slot.action.audio(frame);
    slot.pending = [];
    if (slot.send && "send" in slot.action && typeof slot.action.send === "function") slot.action.send();
  }
  function receive(raw: WebSocket.RawData, binary: boolean) {
    if (closed || closing) return;
    lastSeen = Date.now();
    if (lastSeen - windowStart >= 1000) {
      controls = 0;
      windowStart = lastSeen;
    }
    if (binary) {
      const wire = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      // A server-side fallback can cross the last compact silence frame
      // on the wire. Count it against the idle budget, then discard it.
      const pcm = active?.compressed
        ? decodeDeviceUplink(wire, active.kind === "check", active.flow && active.kind === "call")
        : !active && wire.length === 1 && lastSeen < trailingMuteUntil
          ? decodeDeviceUplink(wire, false, true)
          : wire;
      if (!pcm) {
        reject(1008, "invalid_uplink", wire.length);
        return;
      }
      if (!pcm.length || pcm.length % 2) {
        reject(1008, "invalid_pcm_size", wire.length, pcm.length);
        return;
      }
      if (active?.kind === "call" || active?.kind === "check") {
        if (!captureBudget.consume(pcm.length, performance.now())) {
          reject(1008, "capture_rate", wire.length, pcm.length);
          return;
        }
      } else {
        if (lastSeen - audioWindow >= 1000) {
          bucket = 0;
          audioWindow = lastSeen;
        }
        bucket += pcm.length;
        if (bucket > (active ? 640_000 : 80_000)) {
          reject(1008, "upload_rate", wire.length, pcm.length);
          return;
        }
      }
      if (!active || active.send) return;
      if (lastAudio) maxAudioGap = Math.max(maxAudioGap, lastSeen - lastAudio);
      lastAudio = lastSeen;
      active.wireBytes += wire.length;
      active.pcmBytes += pcm.length;
      if (
        active.flow &&
        active.pcmBytes - active.uplinkAck >= (active.kind === "call" ? audioAckBytes : noteAckBytes)
      ) {
        active.uplinkAck = active.pcmBytes;
        json(active.kind === "call" ? "call.ack" : "note.ack", {
          id: active.id,
          samples: active.uplinkAck / 2,
        });
      }
      if (active.action) {
        const slot = active;
        active.action.audio(pcm);
        // During mute the flow-controlled board sends one-byte runs of
        // zeros. Mark the first ordinary packet, even if the caller is quiet.
        if (slot.awaitingInput && wire.length > 1 && !slot.quiet.signal.aborted) {
          slot.awaitingInput = false;
          slot.trace?.("first_input_packet", { inputMs: slot.pcmBytes / 32, packetMs: pcm.length / 32 });
        }
      } else if (active.kind === "note" && (active.bytes += pcm.length) <= DEVICE_NOTE_MAX_BYTES)
        active.pending.push(pcm);
      else finish(active, "start_unavailable");
      return;
    }
    const data = raw.toString(),
      controlBytes = Buffer.byteLength(data);
    if (++controls > 20) {
      reject(1008, "control_rate", controlBytes);
      return;
    }
    if (controlBytes > 512) {
      reject(1008, "control_size", controlBytes);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      reject(1007, "control_json", controlBytes);
      return;
    }
    if (!msg || typeof msg !== "object") {
      reject(1007, "control_shape", controlBytes);
      return;
    }
    if (msg.type === "ping") {
      json("pong");
      return;
    }
    if (typeof msg.id !== "string" || !uuid.test(msg.id)) {
      reject(1008, "control_id", controlBytes);
      return;
    }
    if (msg.type === "note.timing") {
      const timing = boardNoteTiming(msg);
      if (timing && timingId === msg.id) {
        timingId = undefined;
        console.info(
          JSON.stringify({ source: "device_note", noteId: msg.id, stage: "board_playback", ...timing }),
        );
      }
      return;
    }
    if (msg.type === "link.report") {
      const report = boardLinkReport(msg);
      if (!linkReported && report) {
        linkReported = true;
        console.info(
          JSON.stringify({ source: "device_gateway", event: "board_link_loss", actionId: msg.id, ...report }),
        );
      }
      return;
    }
    if (msg.type === "note.start" || msg.type === "call.start" || msg.type === "call.check") {
      if (active?.id === msg.id) return;
      const compressed = msg.uplink === compressedUplink;
      const compressedOutput = msg.downlink === compressedUplink;
      // Notes stream before an action-level response. Require a complete
      // opt-in to both directions before accepting anything except raw PCM.
      const flow = msg.type !== "call.check" && msg.mediaFlow === 1 && compressed && compressedOutput;
      if (
        msg.uplink !== undefined &&
        ((msg.type === "note.start" && !flow) || (!compressed && msg.uplink !== "pcm16"))
      ) {
        json("error", { id: msg.id, reason: "unsupported_uplink" });
        return;
      }
      if (lastSeen - actionWindow >= 60_000) {
        starts = 0;
        actionWindow = lastSeen;
      }
      if (++starts > 24) {
        reject(1008, "action_rate", controlBytes);
        return;
      }
      const sustained = msg.type === "call.check" && msg.checkVersion === 2;
      if (
        (msg.downlink !== undefined &&
          ((msg.type === "note.start" && !flow) || (!compressedOutput && msg.downlink !== "pcm16"))) ||
        (msg.checkVersion !== undefined && !sustained)
      ) {
        json("error", { id: msg.id, reason: "unsupported_media" });
        return;
      }
      if (active) {
        if (
          msg.type !== "call.check" &&
          active.action &&
          "submitted" in active.action &&
          active.action.submitted
        )
          finish(active, "superseded");
        else {
          json("error", { id: msg.id, reason: "busy" });
          return;
        }
      }
      const snapshot = sustained && msg.checkSnapshot === true;
      const livePlayout =
        msg.type === "note.start"
          ? 0
          : msg.livePlayout === 3 && (compressedOutput || (sustained && msg.downlink === "pcm16"))
            ? 3
            : compressedOutput && msg.livePlayout === 2
              ? 2
              : 0;
      const frameSamples =
        msg.type !== "note.start" && livePlayout !== 3 && compressedOutput && msg.downlinkFrameSamples === 1280
          ? 1280
          : 640;
      lastAudio = maxAudioGap = 0;
      const slot: Active = {
        quiet: new AbortController(),
        validationFailures: 0,
        id: msg.id,
        kind: msg.type === "note.start" ? "note" : msg.type === "call.check" ? "check" : "call",
        compressed,
        compressedOutput,
        flow,
        uplinkAck: 0,
        playbackSent: 0,
        playbackAck: 0,
        sustained,
        snapshot,
        frameSamples,
        livePlayout,
        wireBytes: 0,
        pcmBytes: 0,
        pending: [],
        bytes: 0,
        send: false,
      };
      const programs = Array.isArray(msg.programs) ? msg.programs : undefined;
      slot.device = {
        ...(slot.kind === "call" && msg.workState === true && { workState: true }),
        ...(slot.kind === "call" && msg.endAfterPlayback === true && { endAfterPlayback: true }),
        ...(slot.kind === "call" && msg.earlyGreeting === true && { earlyGreeting: true }),
        startQuestions: slot.kind === "call" && msg.startGame === "twenty_questions",
        games: programs
          ? {
              swims: programs.includes("sammy_swims"),
              hoops: programs.includes("sammy_hoops"),
              questions: true,
            }
          : boardGames,
      };
      if (slot.kind !== "note") {
        const receivedAt = performance.now(),
          wallMs = Date.now();
        slot.trace = (event, metrics) => {
          const elapsedMs = Math.round(performance.now() - receivedAt);
          console.info(
            JSON.stringify({
              source: "device_timeline",
              event,
              callId: slot.id,
              elapsedMs,
              wallMs: wallMs + elapsedMs,
              ...metrics,
            }),
          );
        };
        slot.trace("gateway_received");
      }
      timingId = undefined;
      active = slot;
      bucket = 0;
      audioWindow = lastSeen;
      captureBudget = deviceCaptureBudget(performance.now(), flow);
      void start(slot).catch(() => finish(slot, "device_unavailable"));
    } else if (active && msg.id === active.id) {
      if (msg.type === "playback.ack" && active.flow) {
        if (
          !Number.isSafeInteger(msg.samples) ||
          msg.samples < active.playbackAck / 2 ||
          msg.samples > active.playbackSent / 2
        ) {
          reject(1008, "invalid_playback_ack");
          return;
        }
        active.playbackAck = msg.samples * 2;
      } else if (msg.type === "check.snapshot" && active.kind === "check" && active.snapshot) {
        if (active.action && "snapshot" in active.action && typeof active.action.snapshot === "function")
          active.action.snapshot(msg);
      } else if (msg.type === "note.send" && active.kind === "note" && !active.send) {
        if (active.flow && msg.samples !== active.pcmBytes / 2) {
          finish(active, "incomplete_note");
          return;
        }
        console.info(
          JSON.stringify({
            source: "device_note",
            stage: "upload",
            noteId: active.id,
            durationMs: active.pcmBytes / 32,
            wireBytes: active.wireBytes,
            format: active.compressed ? compressedUplink : "pcm16",
            maxAudioGapMs: maxAudioGap,
            ...boardUploadMetrics(msg),
          }),
        );
        active.send = true;
        if (active.action && "send" in active.action) active.action.send();
      } else if (msg.type === "cancel" || (msg.type === "call.end" && active.kind !== "note")) {
        const reason =
          typeof msg.reason === "string" &&
          /^(?:button|cancelled|usb_end|mic_read|mic_prime|mic_overrun|mic_stalled|dac_write|speaker_overrun|timeout|game_started|game_unavailable|farewell)$/.test(
            msg.reason,
          )
            ? msg.reason
            : "unspecified";
        if (active.launchRequested) {
          const result =
            msg.type === "call.end" &&
            msg.program === active.launchRequested &&
            (reason === "game_started" || reason === "game_unavailable")
              ? reason
              : "game_unconfirmed";
          active.trace?.(result, { program: active.launchRequested });
          active.launchRequested = undefined;
        }
        active.trace?.("board_ended", { reason, ...boardCallMetrics(msg) });
        finish(active, msg.type === "cancel" ? "cancelled" : "ended");
      }
    }
  }
  const heartbeat = setInterval(() => {
    if (Date.now() - lastSeen > 65_000) {
      closing = true;
      logClose(1006, "heartbeat_timeout");
      ws.terminate();
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastSeen > 20_000) ws.ping();
    if (active?.action && !active.validating) {
      const slot = active,
        checkedAt = performance.now();
      slot.validating = true;
      void validate()
        .then((device) => applyBinding(slot, device, checkedAt))
        .catch((error) => {
          if (active !== slot) return;
          if (error instanceof DeviceCallAccessExpired || ++slot.validationFailures >= 2)
            reject(1008, "device_unavailable");
          else slot.trace?.("binding_retry");
        })
        .finally(() => {
          slot.validating = false;
        });
    }
  }, bindingPollMs);
  function listen(link: WebSocket) {
    link.on("error", () => {
      if (link === ws) {
        transportError = true;
        link.terminate();
      }
    });
    link.on("pong", () => {
      if (link === ws) lastSeen = Date.now();
    });
    link.on("message", (raw, binary) => {
      if (link === ws) receive(raw, binary);
    });
    link.once("close", (code) => {
      if (link !== ws) return;
      if (!closing) logClose(code, code === 1008 ? "peer_policy" : "transport_closed");
      closed = true;
      clearInterval(heartbeat);
      if (active) finish(active, "disconnected");
      if (sockets.get(binding.binding)?.ws === ws) sockets.delete(binding.binding);
    });
  }
  listen(ws);
  json("ready", capabilities);
  return (replacement, credential, device, attempt) => {
    // Only exchange the transport of a still-live, freshly authorized call.
    // There is no paid grace period, replay queue or new provider session.
    if (
      closed ||
      closing ||
      ws.readyState !== WebSocket.OPEN ||
      Date.now() - lastSeen >= 20_000 ||
      !credential.equals(hash) ||
      device.binding !== binding.binding ||
      device.profile !== binding.profile ||
      device.conversationId !== binding.conversationId ||
      device.quiet ||
      active?.quiet.signal.aborted ||
      active?.kind !== "call" ||
      !active.action ||
      !active.flow ||
      active.resumed ||
      active.launchRequested ||
      active.farewell ||
      active.id !== attempt.id ||
      active.cursor === undefined ||
      active.cursor !== attempt.cursor
    )
      return false;
    if (active.deviceContextRevision !== device.deviceContextRevision) {
      finish(active, "context_changed");
      return false;
    }
    const old = ws;
    ws = replacement;
    listen(ws);
    old.terminate();
    lastSeen = Date.now();
    linkReported = false;
    active.resumed = true;
    active.uplinkAck = active.pcmBytes;
    active.playbackAck = active.playbackSent;
    active.trace?.("transport_resumed", { inputMs: active.pcmBytes / 32 });
    json("ready", { ...capabilities, resumed: active.id, samples: active.pcmBytes / 2 });
    // Retain the old authorization deadline until the next local poll.
    // A transport handoff does not buy another access interval.
    scheduleQuiet(active, device);
    return true;
  };
}

export async function upgradeSammyDevice(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const deny = (status: string) =>
    socket.end("HTTP/1.1 " + status + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  if (process.env.FAMILY_VOICE_ENABLED !== "1" || !process.env.OPENAI_API_KEY) {
    deny("503 Unavailable");
    return;
  }
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
  if (!token || req.headers.origin) {
    deny("401 Unauthorized");
    return;
  }
  if (authenticating >= 8 || sockets.size >= 64) {
    deny("503 Busy");
    return;
  }
  authenticating++;
  try {
    const hash = voiceTokenHash(token);
    const binding = await pairedDevice(hash);
    if (!binding) {
      deny("401 Unauthorized");
      return;
    }
    const resume = req.headers["x-sammy-resume"];
    let attempt: Handoff | undefined;
    if (resume !== undefined) {
      const parts = typeof resume === "string" ? resume.split("/") : [];
      if (
        parts.length !== 2 ||
        !uuid.test(parts[0]) ||
        !/^\d{1,8}$/.test(parts[1]) ||
        !sockets.has(binding.binding)
      ) {
        deny("409 Call unavailable");
        return;
      }
      attempt = { id: parts[0], cursor: Number(parts[1]) };
      try {
        await validateCallHandoff(hash, attempt.id);
      } catch {
        deny("409 Call unavailable");
        return;
      }
    }
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const current = sockets.get(binding.binding);
      if (attempt) {
        if (current?.takeover(ws, hash, binding, attempt)) current.ws = ws;
        else {
          ws.on("error", () => ws.terminate());
          ws.close(1008, "resume_unavailable");
        }
        return;
      }
      current?.ws.terminate();
      sockets.set(binding.binding, { ws, takeover: attachDevice(ws, hash, binding) });
    });
  } finally {
    authenticating--;
  }
}

export async function drainSammyDevices() {
  const pending = Array.from(
    sockets.values(),
    ({ ws }) =>
      new Promise<void>((resolve) => {
        ws.once("close", resolve);
        ws.terminate();
      }),
  );
  await Promise.all(pending);
  await Promise.allSettled([...settling]);
}
