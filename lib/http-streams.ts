// Next bundles route handlers separately from our Node server. A process
// drain must end read-only streams before HTTP waits for their connections.
// Durable work and the normal request / worker shutdown paths are independent.
const shared = globalThis as typeof globalThis & { sammyHttpDrain?: AbortController };
const draining = (shared.sammyHttpDrain ??= new AbortController());

export function drainHttpStreams() {
  draining.abort();
}

export function streamSignal(...signals: AbortSignal[]) {
  return AbortSignal.any([draining.signal, ...signals]);
}
