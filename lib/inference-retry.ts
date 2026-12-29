// DigitalOcean serverless inference 429 guidance: honor Retry-After from the
// upstream provider, else wait for the soonest nonzero x-ratelimit-reset-*
// (Unix seconds), at least one second, plus 250-500 ms of jitter. A missing or
// zero reset falls back to capped exponential backoff.
// https://docs.digitalocean.com/support/what-retry-or-backoff-behavior-should-i-follow-for-429-responses-from-serverless-inference/
export const maxRateLimitRetries = 5;
const maxBackoffMs = 60_000;

function jitter() {
  return 250 + Math.floor(Math.random() * 250);
}

export function retryAfterMs(headers: Headers, now = Date.now()) {
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

export function rateLimitResetMs(headers: Headers, now = Date.now()) {
  let soonest: number | undefined;
  headers.forEach((value, key) => {
    if (!key.toLowerCase().startsWith("x-ratelimit-reset")) return;
    const reset = Number(value);
    if (!Number.isFinite(reset) || reset <= 0) return;
    const wait = Math.max(reset * 1000 - now, 1000);
    if (soonest === undefined || wait < soonest) soonest = wait;
  });
  return soonest;
}

export function rateLimitDelayMs(headers: Headers, attempt: number, now = Date.now()) {
  const provider = retryAfterMs(headers, now) ?? rateLimitResetMs(headers, now);
  if (provider !== undefined) return provider + jitter();
  return Math.min(500 * 2 ** attempt + jitter(), maxBackoffMs);
}

// Keep only known counters. An arbitrary header name or value can include private data.
export function rateLimitSnapshot(headers: Headers) {
  const snapshot: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (/^x-ratelimit-(?:remaining|limit)-(?:requests|tokens)$/i.test(key) && /^\d{1,20}$/.test(value))
      snapshot[key.toLowerCase()] = value;
  });
  return Object.keys(snapshot).length ? snapshot : undefined;
}
