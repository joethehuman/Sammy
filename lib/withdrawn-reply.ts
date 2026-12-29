import type { PoolClient } from "pg";
import { transaction } from "./db";
import { liveTurn, type Scope } from "./family-context";
import { BrowserTurnDetached } from "./browser-turn-state";
import { recordReplyReview } from "./reply-review-history";
import { followerTimeoutMs, gentlerReply } from "./reply-review";
import { removedReply, type WithdrawnReply } from "./rolling-reply-review";
import { turnSettled } from "./turn-preview";

const commitReserveMs = 1000;

// Caller holds the live turn lock. Only a separately approved replacement
// may enter normal history. Never promote the original draft.
export async function settleWithdrawal(client: PoolClient, id: string, replacement?: string) {
  await client.query(
    `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,reply_preview=NULL,
    reply_withdrawn_at=CASE WHEN $3 THEN NULL ELSE coalesce(reply_withdrawn_at,clock_timestamp()) END,
    answered_at=clock_timestamp() WHERE id=$1`,
    [id, replacement ?? removedReply, Boolean(replacement)],
  );
}

export async function withdrawReviewedReply(
  scope: Scope,
  revision: number,
  reply: WithdrawnReply,
  signal: AbortSignal,
  source: "web" | "note" | "delegation",
  age?: import("./reply-review").ReviewAge,
) {
  const pending = await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    signal.throwIfAborted();
    if (
      !turn ||
      turn.private_google ||
      turn.conversation_mode !== "managed" ||
      turn.context_revision !== revision
    )
      throw new BrowserTurnDetached();

    const deadline = turn.deadline.getTime();
    const retry =
      reply.flag.verdict === "rephrase" && deadline - Date.now() > followerTimeoutMs + commitReserveMs;
    if (retry) {
      // Erase the draft before any extra inference. A later worker will
      // settle the tombstone instead of replaying this turn or its tools.
      await client.query(
        "UPDATE turns SET reply_preview=NULL,reply_withdrawn_at=clock_timestamp() WHERE id=$1",
        [scope.id],
      );
      if (scope.browserClaim)
        await client.query("UPDATE browser_turn_jobs SET progress=NULL WHERE turn_id=$1", [scope.id]);
    } else await settleWithdrawal(client, scope.id);
    await recordReplyReview(client, { profile: scope.profileId, id: scope.id, source }, turn.question, reply);
    return retry ? { deadline, question: turn.question } : undefined;
  });
  turnSettled.emit(scope.id);
  if (!pending) return;

  // Reserve time to commit the safe fallback before the original turn expires.
  const until = pending.deadline - commitReserveMs;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, until - Date.now()))]);
  let replacement: string | undefined;
  try {
    replacement = await gentlerReply(scope.profileId, scope.id, pending.question, age, until, bounded);
    if (replacement === reply.checked.trim() || replacement === reply.generated.trim()) replacement = undefined;
  } catch {
    signal.throwIfAborted();
  }
  await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    signal.throwIfAborted();
    if (
      !turn?.reply_withdrawn_at ||
      turn.private_google ||
      turn.conversation_mode !== "managed" ||
      turn.context_revision !== revision
    )
      throw new BrowserTurnDetached();
    await settleWithdrawal(client, scope.id, replacement);
  });
  turnSettled.emit(scope.id);
}
