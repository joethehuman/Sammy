// The socket is authenticated, but fields are still untrusted. Do not log
// device-supplied text, network identifiers, transcripts or audio.
function numbers(message: Record<string, unknown>, fields: Record<string, [number, number]>) {
  const metrics: Record<string, number> = {};
  for (const [key, [min, max]] of Object.entries(fields)) {
    const value = message[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max)
      metrics[key] = value;
  }
  return metrics;
}

const linkFields: Record<string, [number, number]> = {
  minRssi: [-127, -1],
  wifiPowerSave: [0, 2],
  backlogMs: [0, 90_000],
  maxWriteMs: [0, 90_000],
  maxLoopMs: [0, 90_000],
  maxAckMs: [0, 90_000],
  blocked: [0, 10_000_000],
  micRestarts: [0, 1],
  micFailed: [0, 1],
};

export function boardCallMetrics(message: Record<string, unknown>) {
  return numbers(message, {
    ...linkFields,
    underruns: [0, 10_000],
    rebufferMs: [0, 900_000],
    rxGapMs: [0, 900_000],
    dacGapMs: [0, 900_000],
    greetingDacMs: [1, 30_000],
    chimeDacMs: [1, 30_000],
    liveReadyMs: [1, 30_000],
  });
}

export function boardUploadMetrics(message: Record<string, unknown>) {
  return numbers(message, { ...linkFields, releaseToSendMs: [0, 90_000] });
}

export function boardNoteTiming(message: Record<string, unknown>) {
  const detail = numbers(message, {
    releaseToAcceptedMs: [0, 300_000],
    releaseToFirstFrameMs: [0, 300_000],
    releaseToDacMs: [1, 300_000],
    muted: [0, 1],
  });
  if (
    Object.keys(detail).length === 4 &&
    detail.releaseToAcceptedMs <= detail.releaseToFirstFrameMs &&
    detail.releaseToFirstFrameMs <= detail.releaseToDacMs
  )
    return detail;
}

const causes = new Set([
  "wifi",
  "poll",
  "receive",
  "socket_flags",
  "pong",
  "ping_send",
  "queue",
  "write_stalled",
  "ack_stalled",
  "upload",
  "peer_timeout",
  "snapshot",
  "cancelled",
]);

export function boardLinkReport(message: Record<string, unknown>) {
  const { reason, kind } = message;
  if (typeof reason !== "string" || !causes.has(reason) || (kind !== "call" && kind !== "note")) return;
  return {
    kind,
    reason,
    ...numbers(message, {
      ...linkFields,
      wifiReason: [1, 255],
      closeCode: [1000, 4999],
      writeError: [-65535, -1],
      writeErrno: [1, 4096],
      txAgeMs: [0, 90_000],
      lastRxMs: [0, 120_000],
      ackAgeMs: [0, 90_000],
      sentMs: [0, 930_000],
      confirmedMs: [0, 930_000],
    }),
  };
}
