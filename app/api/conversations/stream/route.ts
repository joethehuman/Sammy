import { setTimeout as delay } from "node:timers/promises";
import { streamSignal } from "../../../../lib/http-streams";
import { scopedDb } from "../../../../lib/db-scope";
import { householdActor, uuid } from "../../../../lib/household";
import { googleApprovalReceiptId } from "../../../../lib/google-approval-card";
import { turnPreviews, turnSettled } from "../../../../lib/turn-preview";

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const profile = query.get("profile") ?? "";
  const conversation = query.get("conversation") ?? "";
  const id = query.get("turn") ?? "";
  const headers = { "Cache-Control": "private, no-store, no-transform", Vary: "Cookie" };
  if (![profile, conversation, id].every((value) => uuid.test(value)))
    return new Response(null, { status: 400, headers });
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile))
    return new Response(null, { status: 404, headers });

  const db = scopedDb(profile, actor.userId);
  const snapshot = async () =>
    (
      await db.query<{
        active: boolean;
        managed: boolean;
        withdrawn: boolean;
        preview: string | null;
        location: boolean;
        workspace: boolean;
        progress: string | null;
        approved: string | null;
      }>(
        `SELECT t.status IN ('pending','running') AND t.deadline>now() AS active,
       p.conversation_mode='managed' AS managed,
       t.context_revision=p.context_revision AND t.reply_withdrawn_at IS NOT NULL AS withdrawn,
       CASE WHEN t.context_revision=p.context_revision AND t.reply_withdrawn_at IS NULL THEN t.reply_preview END AS preview,
       CASE WHEN p.conversation_mode='managed' AND t.status='complete' AND t.context_revision=p.context_revision
            THEN t.family_display_answer END AS approved,
       coalesce(t.location_state='requested' AND t.location_until>now(),false) AS location, t.workspace_turn AS workspace,
       CASE WHEN t.workspace_turn AND NOT c.is_main AND c.project_title IS NOT NULL THEN t.project_phase END AS progress
     FROM turns t JOIN profiles p ON p.id=t.profile_id JOIN memberships m ON m.household_id=p.household_id
     JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
     WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.id=$3 AND m.user_id=$4
       AND (m.role='owner' OR m.profile_id=p.id)
       AND NOT EXISTS (SELECT FROM sammy_call_requests r WHERE r.turn_id=t.id AND r.conversation_id=$2)`,
        [profile, conversation, id, actor.userId],
      )
    ).rows[0];
  // Subscribe before the authorization read. Its result is also the first
  // snapshot unless a commit raced the query.
  let dirty = false;
  let waitingForText: (() => void) | undefined;
  const wake = () => {
    dirty = true;
    waitingForText?.();
  };
  const release = () => {
    turnSettled.off(id, wake);
  };
  turnSettled.on(id, wake);
  let row = await snapshot().catch((error) => {
    release();
    throw error;
  });
  if (!row) {
    release();
    return new Response(null, { status: 404, headers });
  }
  const stop = new AbortController();
  const signal = streamSignal(request.signal, stop.signal);
  const encoder = new TextEncoder();
  async function* events() {
    let previous = "",
      checked = Date.now();
    const started = checked;
    // The timed check covers replicas, reconnects and updates from a device.
    try {
      while (!signal.aborted) {
        if (dirty || Date.now() - checked >= 1200) {
          dirty = false;
          row = await snapshot();
          checked = Date.now();
        }
        if (signal.aborted) return;
        if (!row?.active) {
          const text =
            row?.approved && googleApprovalReceiptId(row.approved)
              ? "Preparing the Google request…"
              : (row?.approved ?? "");
          yield "event: settled\ndata: " +
            JSON.stringify(row && !row.managed ? {} : { text, ...(row?.withdrawn && { removed: true }) }) +
            "\n\n";
          return;
        }
        if (Date.now() - started >= 45_000) {
          yield "event: renew\ndata: {}\n\n";
          return;
        }
        const state = JSON.stringify({
          text: row.managed ? (row.preview ?? "") : (turnPreviews.get(id) ?? ""),
          location: row.location,
          workspace: row.workspace,
          progress: row.progress,
          ...(row.withdrawn && { rephrasing: true }),
        });
        if (state !== previous) {
          previous = state;
          yield "data: " + state + "\n\n";
        }
        // When the first preview commits just after a poll, waiting for the
        // next poll adds a full interval to first text. Wake the authorized
        // read immediately. Keep coalescing updates once text is visible.
        if (row.managed && !row.preview) {
          if (dirty || signal.aborted) continue;
          await new Promise<void>((resolve) => {
            const resume = () => {
              clearTimeout(timer);
              waitingForText = undefined;
              signal.removeEventListener("abort", resume);
              resolve();
            };
            const timer = setTimeout(resume, 70);
            waitingForText = resume;
            signal.addEventListener("abort", resume, { once: true });
          });
        } else await delay(70, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      release();
    }
  }
  const iterator = events();
  return new Response(
    new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await iterator.next();
          if (chunk.done) controller.close();
          else controller.enqueue(encoder.encode(chunk.value));
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel() {
        release();
        stop.abort();
        await iterator.return(undefined);
      },
    }),
    { headers: { ...headers, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" } },
  );
}
