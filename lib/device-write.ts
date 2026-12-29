// A live call may receive a new utterance while a proposed write is being
// prepared or reviewed. Stop at the last point before the broker commits
// it. No database lock spans speech, classification or the wait.
export class SupersededDeviceWrite extends Error {}

export class DeviceWrite {
  private state: "open" | "claimed" | "withdrawn" = "open";
  private hold?: Promise<void>;

  // A stale pause callback can be a no-op. A spoken withdrawal must
  // observe the actual, irreversible state of the original write.
  get withdrawn() {
    return this.state === "withdrawn";
  }

  pause() {
    if (this.state !== "open" || this.hold) return;
    let resolve!: () => void;
    const pending = (this.hold = new Promise<void>((done) => {
      resolve = done;
    }));
    return (decision: "keep" | "withdraw") => {
      if (this.hold !== pending) return;
      if (decision !== "keep") this.state = "withdrawn";
      this.hold = undefined;
      resolve();
    };
  }

  async claim(signal?: AbortSignal) {
    while (this.hold) {
      signal?.throwIfAborted();
      if (!signal) await this.hold;
      else {
        let abort!: () => void;
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
        });
        signal.addEventListener("abort", abort, { once: true });
        try {
          await Promise.race([this.hold, stopped]);
        } finally {
          signal.removeEventListener("abort", abort);
        }
      }
    }
    signal?.throwIfAborted();
    if (this.state !== "open") throw new SupersededDeviceWrite();
    this.state = "claimed";
  }
}
