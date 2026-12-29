// Let an in-flight operation finish, but do not start another after shutdown.
export function startWorkerLoop(
  run: (signal: AbortSignal) => Promise<void>,
  intervalMs: number,
  failureMessage: string,
  initialDelayMs = 0,
) {
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  function schedule(delay: number) {
    timer = setTimeout(tick, delay).unref();
  }
  function tick() {
    active = run(shutdown.signal)
      .catch(() => console.warn(failureMessage))
      .finally(() => {
        active = undefined;
        if (!shutdown.signal.aborted) schedule(intervalMs);
      });
  }
  if (initialDelayMs) schedule(initialDelayMs);
  else tick();
  return async () => {
    shutdown.abort();
    clearTimeout(timer);
    await active;
  };
}
