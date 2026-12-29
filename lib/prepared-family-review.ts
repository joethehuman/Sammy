import type { Scope } from "./family-context";
import { projectEvent } from "./project-trace";
import { isFamilyAnswer } from "./family-policy";
import { familyPublicationText, familyReviewUnavailable } from "./family-publication";

// Private to one live turn. No partial tokens or verdicts are exposed to the
// transcript. The broker still acquires its normal live-turn lock before commit.
export class PreparedFamilyReview {
  private readonly scope: Scope;
  private readonly revision: number;
  private readonly signal: AbortSignal;
  private pending?: {
    text: string;
    started: number;
    abort: AbortController;
    result: Promise<{ text: string; completedAt: number }>;
  };

  constructor(
    scope: Scope,
    revision: number,
    signal: AbortSignal,
    private readonly memberQuestions?: string[],
    private readonly onReviewCompleted?: (at: number) => void,
    private readonly receipt?: (text: string, check: () => Promise<string>) => Promise<string>,
  ) {
    this.scope = { ...scope };
    this.revision = revision;
    this.signal = signal;
  }

  prepare(candidate: string) {
    if (this.pending || this.signal.aborted || !isFamilyAnswer(candidate)) return;
    const text = candidate.trim(); // The broker publishes the trimmed say text.
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, this.signal]);
    // A cancelled attempt can be discarded without leaving an unhandled rejection.
    const started = performance.now();
    const result = familyPublicationText(
      text,
      this.scope.profileId,
      signal,
      this.memberQuestions,
      this.scope.id,
    )
      .catch(() => familyReviewUnavailable)
      .then((published) => ({ text: published, completedAt: performance.now() }));
    this.pending = { text, started, abort, result };
  }

  async publishedText(scope: Scope, revision: number, text: string) {
    this.signal.throwIfAborted();
    if (
      scope.id !== this.scope.id ||
      scope.profileId !== this.scope.profileId ||
      scope.sessionId !== this.scope.sessionId ||
      revision !== this.revision
    )
      throw new Error("Stale managed family review");
    if (!isFamilyAnswer(text)) throw new Error("Invalid managed publication");
    return this.receipt ? this.receipt(text, () => this.check(text)) : this.check(text);
  }

  private async check(text: string) {
    const matched = this.pending?.text === text;
    if (!matched) {
      this.cancel();
      this.prepare(text);
    }
    const current = this.pending;
    if (!current || current.text !== text) throw new Error("Managed review candidate changed");
    projectEvent("managed_review_join", {
      turnId: this.scope.id,
      reason: matched ? "matched" : "fresh",
      elapsedMs: Math.round(performance.now() - current.started),
    });
    const result = await current.result;
    this.signal.throwIfAborted();
    current.abort.signal.throwIfAborted();
    this.onReviewCompleted?.(result.completedAt);
    return result.text;
  }

  cancel() {
    this.pending?.abort.abort();
    this.pending = undefined;
  }
}
