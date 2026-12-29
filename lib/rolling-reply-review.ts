import type { ReplyFlag, ReplyVerdict } from "./reply-review";

type Verdict = "allowed" | "declined" | "unavailable";
export type WithdrawnReply = {
  checked: string;
  generated: string;
  published: string;
  earlierApprovals: number;
  elapsedMs: number;
  reviewMs: number;
  flag: ReplyFlag;
};
type Options = {
  review(text: string, signal: AbortSignal): Promise<ReplyVerdict>;
  publish(text: string, final: boolean): Promise<void>;
  withdraw(reply: WithdrawnReply): Promise<void>;
  // Interrupt already queued media before waiting for a durable withdrawal.
  onDecline?(): void;
  signal?: AbortSignal;
};

export const removedReply = "Response removed.";

// One cumulative review while streaming. The exact final check may overlap
// the last prefix. A newer snapshot never supersedes an adverse verdict.
export class RollingReplyReview {
  private readonly controller = new AbortController();
  private readonly stopChecks = new AbortController();
  private readonly signal: AbortSignal;
  private readonly reviewSignal: AbortSignal;
  private latest = "";
  private approved = "";
  private checked = "";
  private sent = "";
  private approvals = 0;
  private readonly opened = performance.now();
  private denied = false;
  private final?: { text: string; result: Promise<Verdict> };
  private closed = false;
  private checking?: Promise<void>;
  private delivery: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private deliveryTimer?: ReturnType<typeof setTimeout>;
  private error?: Error;

  constructor(private readonly options: Options) {
    this.signal = options.signal
      ? AbortSignal.any([options.signal, this.controller.signal])
      : this.controller.signal;
    this.reviewSignal = AbortSignal.any([this.signal, this.stopChecks.signal]);
  }

  get started() {
    return Boolean(this.latest);
  }
  get blocked() {
    return this.denied;
  }

  private enqueue(operation: () => Promise<void>) {
    this.delivery = this.delivery
      .then(async () => {
        if (!this.signal.aborted) await operation();
      })
      .catch((error) => {
        this.error = error instanceof Error ? error : new Error("Reply delivery failed");
        this.controller.abort();
      });
  }

  private publish() {
    if (this.denied || this.signal.aborted || this.latest === this.sent || this.deliveryTimer) return;
    this.deliveryTimer = setTimeout(
      () => {
        this.deliveryTimer = undefined;
        this.enqueue(async () => {
          if (this.denied || this.closed || this.latest === this.sent) return;
          this.sent = this.latest;
          await this.options.publish(this.sent, false);
        });
      },
      this.sent ? 100 : 0,
    );
  }

  append(text: string) {
    if (this.denied || this.closed || this.signal.aborted || !text.trim() || this.latest === text) return;
    this.latest = text;
    this.publish();
    this.schedule();
  }

  private schedule() {
    if (
      this.timer ||
      this.checking ||
      this.closed ||
      this.denied ||
      this.signal.aborted ||
      this.latest === this.checked
    )
      return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.check();
    }, 350);
  }

  private check() {
    const prefix = this.checking;
    if (prefix && (!this.closed || this.checked === this.latest)) return prefix;
    const text = this.latest;
    this.checked = text;
    const current = (async () => {
      const started = performance.now();
      let verdict: ReplyVerdict;
      try {
        verdict = await this.options.review(text, this.reviewSignal);
      } catch {
        verdict = "unavailable";
      }
      if (this.reviewSignal.aborted) return;
      if (typeof verdict === "object" || verdict === "declined") {
        this.denied = true;
        // Stop the other check, keeping the withdrawal and archive alive.
        this.stopChecks.abort();
        const now = performance.now();
        const reply: WithdrawnReply = {
          checked: text,
          generated: this.latest,
          published: this.sent,
          earlierApprovals: this.approvals,
          elapsedMs: Math.round(now - this.opened),
          reviewMs: Math.round(now - started),
          flag: verdict === "declined" ? { verdict, category: "unspecified", reviewer: "unknown" } : verdict,
        };
        try {
          this.options.onDecline?.();
        } catch (error) {
          this.error = error instanceof Error ? error : new Error("Could not interrupt speech");
        }
        this.enqueue(() => this.options.withdraw(reply));
      } else if (verdict === "allowed") {
        if (this.checked === text) this.approved = text;
        this.approvals++;
      }
    })();
    const checks = prefix ? Promise.all([prefix, current]).then(() => {}) : current;
    const settled = checks.finally(() => {
      if (this.checking === settled) {
        this.checking = undefined;
        this.schedule();
      }
    });
    this.checking = settled;
    return settled;
  }

  finish(text: string, publishFinal = true): Promise<Verdict> {
    if (this.final) {
      if (this.final.text !== text) return Promise.reject(new Error("Reply changed after completion"));
      return this.final.result;
    }
    this.append(text);
    const result = this.finishReview(text, publishFinal);
    this.final = { text, result };
    return result;
  }

  private async finishReview(text: string, publishFinal: boolean): Promise<Verdict> {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.deliveryTimer);
    const hasWords = Boolean(text.trim());
    if (publishFinal && hasWords)
      this.enqueue(async () => {
        if (!this.denied) {
          this.sent = text;
          await this.options.publish(text, true);
        }
      });
    // Even if a provider drops the final text, review the last real preview.
    // Start the already-required final check now. Wait for both results.
    if (!this.denied && !this.signal.aborted && this.started && this.checked !== this.latest) this.check();
    await this.checking;
    await this.delivery;
    if (this.error) throw this.error;
    this.signal.throwIfAborted();
    return this.denied ? "declined" : hasWords && this.approved === text ? "allowed" : "unavailable";
  }

  async discard() {
    try {
      // An inference repair can replace a partial response after it was
      // visible. Its final classification still applies to the whole turn.
      if (this.started) await this.finish(this.latest, false);
    } finally {
      this.cancel();
    }
  }

  // A failed or aborted provider read can race a follower decision. Let a
  // queued withdrawal commit before the caller tears down its signal.
  async drain() {
    await this.checking;
    await this.delivery;
    if (this.error) throw this.error;
  }

  cancel() {
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.deliveryTimer);
  }
}
