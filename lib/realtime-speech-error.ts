// Provider messages can contain the script or other private request details.
// Only bounded categories and HTTP status codes belong in the diagnostics.
type SpeechReason =
  | "transcript_mismatch"
  | "missing_transcript"
  | "missing_audio"
  | "invalid_audio"
  | "disconnected"
  | "timeout"
  | "provider_unavailable"
  | "rate_limit"
  | "quota"
  | "access_denied"
  | "filtered"
  | "cancelled"
  | "incomplete"
  | "rejected"
  | "invalid_script"
  | "unknown";

export class SpeechFailure extends Error {
  constructor(
    readonly reason: SpeechReason,
    readonly status?: number,
  ) {
    super(reason);
  }

  get retryable() {
    return (
      this.reason === "transcript_mismatch" ||
      this.reason === "missing_transcript" ||
      this.reason === "missing_audio" ||
      this.reason === "disconnected" ||
      this.reason === "provider_unavailable"
    );
  }
}

export function speechFailure(error: unknown): SpeechFailure {
  if (error instanceof SpeechFailure) return error;
  if (error instanceof Error && error.name === "TimeoutError") return new SpeechFailure("timeout");
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    const { status } = error;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      if (status === 429) return new SpeechFailure("rate_limit", status);
      if (status === 401 || status === 403) return new SpeechFailure("access_denied", status);
      if ([500, 502, 503, 504].includes(status)) return new SpeechFailure("provider_unavailable", status);
      return new SpeechFailure("rejected", status);
    }
  }
  return new SpeechFailure("unknown");
}

type ProviderError = { code?: string; type?: string };
export function speechRejection(error?: ProviderError, status?: string, reason?: string) {
  const codes = [error?.code, error?.type, reason];
  if (codes.includes("content_filter") || codes.includes("content_policy_violation"))
    return new SpeechFailure("filtered");
  if (status === "cancelled") return new SpeechFailure("cancelled");
  if (codes.includes("insufficient_quota")) return new SpeechFailure("quota", 429);
  if (codes.includes("rate_limit_exceeded") || codes.includes("rate_limit_error"))
    return new SpeechFailure("rate_limit", 429);
  if (codes.includes("invalid_api_key") || codes.includes("authentication_error"))
    return new SpeechFailure("access_denied");
  if (status === "incomplete") return new SpeechFailure("incomplete");
  if (codes.includes("server_error") || codes.includes("service_unavailable"))
    return new SpeechFailure("provider_unavailable");
  return new SpeechFailure("rejected");
}
