import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeVoiceBlock } from "./voice-adpcm";
import type { DeviceActionIO } from "./device-note";

let recording: Promise<Buffer> | undefined;
function recordedSpeech() {
  // CMU Flite 2.2's US English SLT voice reads two six-second phrases.
  // Each includes a 310 ms pause. The final words are "blue" and "green".
  return (recording ??= readFile(new URL("../firmware/main/device-duplex.ima", import.meta.url)).then(
    (bytes) => {
      if (bytes.length !== 300 * 324) throw new Error("Incomplete speech fixture");
      const frames: Buffer[] = [];
      for (let i = 0; i < bytes.length; i += 324) {
        const frame = decodeVoiceBlock(bytes.subarray(i, i + 324));
        if (!frame || frame.length !== 1280) throw new Error("Invalid speech fixture");
        frames.push(frame);
      }
      return Buffer.concat(frames);
    },
  ));
}

function shortTone() {
  const samples = 6400,
    tone = Buffer.alloc(samples * 2);
  for (let sample = 0; sample < samples; sample++) {
    const envelope = Math.min(1, sample / 160, (samples - 1 - sample) / 160);
    tone.writeInt16LE(Math.round(2000 * envelope * Math.sin((sample * 2 * Math.PI * 440) / 16000)), sample * 2);
  }
  return tone;
}

const snapshotFields = ["tx", "wire", "rx", "dac", "under", "dacGapMs"] as const;
type BoardSnapshot = Record<(typeof snapshotFields)[number], number>;

export function validateBoardSnapshot(
  msg: Record<string, unknown>,
  received: number,
  wire: number | undefined,
  sent: number | undefined,
  expected: number,
) {
  if (
    !snapshotFields.every(
      (key) => typeof msg[key] === "number" && Number.isSafeInteger(msg[key]) && (msg[key] as number) >= 0,
    )
  )
    return { reason: "check_snapshot_invalid" };
  const board = Object.fromEntries(snapshotFields.map((key) => [key, msg[key]])) as BoardSnapshot;
  if (board.tx !== received || board.wire !== wire) return { board, reason: "check_uplink_mismatch" };
  if (board.rx !== expected || board.dac !== expected || sent !== expected)
    return { board, reason: "check_downlink_mismatch" };
  if (board.under !== 0 || board.dacGapMs > 45) return { board, reason: "check_dac_gap" };
  return { board };
}

// Both versions exercise the authenticated media path without a provider or
// conversation record. The sustained diagnostic also verifies both listen cycles.
export function deviceCheck(io: DeviceActionIO, sustained = false, checkSnapshot = false) {
  let bytes = 0,
    signalSamples = 0,
    silentSamples = 0,
    round = 0,
    downlinkBytes = 0;
  let muteRun = 0,
    longestMute = 0,
    resumed = 0,
    maxInputGapMs = 0;
  const started = performance.now();
  let lastInput = started;
  const abort = new AbortController();
  let observation: NodeJS.Timeout | undefined;
  let waitingSnapshot = false,
    gapCount = 0;
  const rounds: { round: number; muteSamples: number; resumedSamples: number; rearmed: boolean }[] = [];
  let board: Record<string, number> | undefined;
  let reported = false;
  function reportFailure(reason: string) {
    if (sustained && !reported) {
      reported = true;
      const metrics = {
        round,
        receivedBytes: bytes,
        signalSamples,
        silentSamples,
        longestMuteSamples: longestMute,
        resumedSamples: resumed,
        downlinkBytes: io.deviceAudioStats?.().bytes ?? downlinkBytes,
        maxInputGapMs: Math.round(maxInputGapMs),
        gapCount,
        rounds,
        board,
        serverOutput: io.deviceAudioStats?.(),
        elapsedMs: Math.round(performance.now() - started),
      };
      io.event("check.stats", metrics);
      console.info(
        JSON.stringify({ source: "device_check", event: "media_summary", checkId: io.id, reason, ...metrics }),
      );
    }
  }
  function fail(reason: string) {
    reportFailure(reason);
    io.finish(reason);
  }
  const deadline = setTimeout(() => fail("check_timeout"), sustained ? 45_000 : 12_000);
  const requiredMute = sustained ? 80_000 : 4800;

  async function play() {
    round++;
    muteRun = longestMute = resumed = 0;
    const id = randomUUID();
    if (sustained) {
      const all = await recordedSpeech();
      if (abort.signal.aborted) return;
      const phrase = all.subarray((round - 1) * 192_000, round * 192_000);
      // Delay the next packet mid-utterance without inserting or removing a
      // single audio sample. The board's jitter buffer must carry this gap.
      await io.playback.append(id, phrase.subarray(0, 96_000));
      await sleep(180, undefined, { signal: abort.signal });
      await io.playback.append(id, phrase.subarray(96_000));
      downlinkBytes += phrase.length;
    } else await io.playback.append(id, shortTone());
    if (abort.signal.aborted) return;
    await io.playback.end(id);
    if (abort.signal.aborted) return;
    const afterToneBytes = bytes;
    observation = setTimeout(
      () => {
        const elapsed = performance.now() - started;
        maxInputGapMs = Math.max(maxInputGapMs, performance.now() - lastInput);
        const rearmed =
          longestMute >= requiredMute &&
          resumed >= (sustained ? 32_000 : 3200) &&
          bytes - afterToneBytes >= (sustained ? 150_000 : 32_000);
        if (sustained) rounds.push({ round, muteSamples: longestMute, resumedSamples: resumed, rearmed });
        if (!sustained && !rearmed) {
          fail("check_incomplete");
          return;
        }
        // Observe both turns even after a transport stall. TCP will deliver
        // frames in order. Only final sample totals and real DAC counters can
        // tell whether a delayed frame actually cost the board audio.
        if (sustained && round < 2) {
          begin();
          return;
        }
        if (sustained && checkSnapshot) {
          waitingSnapshot = true;
          io.event("check.snapshot");
          observation = setTimeout(() => fail("check_snapshot_timeout"), 4000);
          return;
        }
        if (sustained && !completeTimeline(elapsed)) {
          fail("check_incomplete");
          return;
        }
        complete(elapsed);
      },
      sustained ? 6000 : 2000,
    );
  }
  function completeTimeline(elapsed: number) {
    return (
      elapsed >= 25_000 &&
      bytes >= elapsed * 32 * 0.85 &&
      bytes <= elapsed * 32 * 1.15 &&
      rounds.length === 2 &&
      rounds.every((value) => value.rearmed)
    );
  }
  function complete(elapsed: number) {
    io.event("check.result", {
      receivedBytes: bytes,
      signalSamples,
      silentSamples,
      ...(sustained
        ? {
            checkVersion: 2,
            rounds: round,
            elapsedMs: Math.round(elapsed),
            downlinkBytes,
            maxInputGapMs: Math.round(maxInputGapMs),
            gapCount,
            ...(board ? { board, snapshotVerified: true } : {}),
          }
        : {}),
    });
    io.finish("check_complete");
  }
  function begin() {
    void play().catch(() => {
      if (!abort.signal.aborted) fail("check_unavailable");
    });
  }

  io.event("call.ready");
  return {
    audio(pcm: Buffer) {
      if (abort.signal.aborted) return;
      const now = performance.now();
      const gap = now - lastInput;
      maxInputGapMs = Math.max(maxInputGapMs, gap);
      if (sustained && bytes > 0 && gap > 1300) gapCount++;
      lastInput = now;
      const firstSample = bytes / 2;
      bytes += pcm.length;
      for (let offset = 0; offset < pcm.length; offset += 2) {
        const sample = pcm.readInt16LE(offset);
        if (!sample) {
          silentSamples++;
          if (round) longestMute = Math.max(longestMute, ++muteRun);
        } else {
          const expected = (firstSample + offset / 2) % 32 < 16 ? 1024 : -1024;
          if (sample !== expected) {
            fail("check_invalid_pcm");
            return;
          }
          signalSamples++;
          muteRun = 0;
          if (longestMute >= requiredMute) resumed++;
        }
      }
      if (!round && signalSamples >= (sustained ? 48_000 : 16_000)) {
        if (now - started < (sustained ? 2500 : 600)) {
          io.finish("check_bad_cadence");
          return;
        }
        begin();
      }
    },
    snapshot(msg: Record<string, unknown>) {
      if (!waitingSnapshot || abort.signal.aborted) return;
      waitingSnapshot = false;
      clearTimeout(observation);
      const checked = validateBoardSnapshot(
        msg,
        bytes,
        io.uplinkStats?.().bytes,
        io.deviceAudioStats?.().bytes,
        downlinkBytes,
      );
      board = checked.board;
      if (checked.reason) {
        fail(checked.reason);
        return;
      }
      const elapsed = performance.now() - started;
      if (!completeTimeline(elapsed)) {
        fail("check_incomplete");
        return;
      }
      complete(elapsed);
    },
    stop(reason?: string) {
      abort.abort();
      clearTimeout(deadline);
      clearTimeout(observation);
      if (reason !== "check_complete") {
        reportFailure(reason ?? "cancelled");
        io.playback.stop();
      }
    },
  };
}
