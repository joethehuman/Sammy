import type { ConversationMode } from "./conversation-mode";
import { familyReviewUnavailable } from "./family-publication";
import { projectDetailsSql, projectMessage, type ProjectStatus } from "./project-status";
import { directMediaStatusSql, directMediaReceiptSql } from "./media-status-sql";
import { mediaAnswer, mediaMessage, missingMedia, type MediaStatus } from "./media-status";
import { spokenRecipeReceipt } from "./family-recipe";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { transcriptDisplays } from "./family-transcript-display";
import { scopedDb, setDeviceScope } from "./db-scope";
import { transaction } from "./db";
import { directTurnScope } from "./agent-binding";
import { expireProfileTurns, insertManagedTurn } from "./managed-turn";
import { isFamilyAnswer, type Question } from "./family-policy";
import type { AvatarPreset, VoicePreset } from "./voice-presets";

type Binding = {
  id: string;
  profile_id: string;
  conversation_id: string;
  context_revision: number;
  conversation_mode: ConversationMode;
  quiet: boolean;
  active_alerts: ("timer" | "alarm")[];
};

export function voiceTokenHash(token: string) {
  return createHash("sha256").update(token).digest();
}

export async function liveBinding(client: PoolClient, hash: Buffer) {
  const profileId = await setDeviceScope(client, hash);
  if (!profileId) return null;
  // Lock in the same order used by the browser and Harness callback.
  await client.query("SELECT id FROM profiles WHERE id = $1 FOR UPDATE", [profileId]);
  const result = await client.query<Binding>(
    `SELECT b.id, p.conversation_mode, b.profile_id, b.conversation_id, p.context_revision, public.sammy_quiet_now(p.id) AS quiet,
       array_remove(ARRAY[CASE WHEN b.timer_due>now() THEN 'timer' END,CASE WHEN b.alarm_due>now() THEN 'alarm' END],NULL) AS active_alerts
     FROM voice_bindings b JOIN profiles p ON p.id = b.profile_id
     WHERE b.token_hash = $1 AND p.allow_devices AND b.revoked_at IS NULL AND b.expires_at > now()
     FOR UPDATE OF b`,
    [hash],
  );
  const binding = result.rows[0];
  if (binding)
    await client.query(
      `UPDATE voice_bindings SET last_used_at=clock_timestamp()
    WHERE id=$1 AND (last_used_at IS NULL OR last_used_at<now()-interval '5 minutes')`,
      [binding.id],
    );
  return binding ?? null;
}

async function quotaAvailable(client: PoolClient, profileId: string) {
  const result = await client.query<{ available: boolean }>(
    `SELECT count(*) < 24 AS available FROM voice_attempts a JOIN voice_bindings b ON b.id = a.binding_id
     WHERE b.profile_id = $1 AND a.created_at > now() - interval '1 minute'`,
    [profileId],
  );
  return result.rows[0].available;
}

async function activeTurn(client: PoolClient, profileId: string) {
  const active = await client.query(
    "SELECT 1 FROM turns WHERE profile_id = $1 AND origin_turn_id IS NULL AND status IN ('pending','running')",
    [profileId],
  );
  return Boolean(active.rowCount);
}

export async function reserveVoice(
  hash: Buffer,
  id: string,
  {
    managedOnly = false,
    callId,
    callMessageId,
    voiceNote = false,
  }: { managedOnly?: boolean; callId?: string; callMessageId?: string; voiceNote?: boolean } = {},
) {
  return transaction(async (client) => {
    const binding = await liveBinding(client, hash);
    if (!binding) return 401;
    if (binding.quiet || (managedOnly && binding.conversation_mode !== "managed")) return 403;

    if (callId) {
      const call = await client.query(
        `SELECT 1 FROM device_calls WHERE id=$1 AND binding_id=$2 AND profile_id=$3
        AND conversation_id=$4 AND context_revision=$5 AND ended_at IS NULL AND lease_until>now() FOR UPDATE`,
        [callId, binding.id, binding.profile_id, binding.conversation_id, binding.context_revision],
      );
      if (!call.rowCount) return 410;
    }
    const previous = await client.query<{ state: string; live: boolean }>(
      `SELECT state, deadline > now() AND context_revision = $3 AS live
       FROM voice_attempts WHERE client_turn_id = $1 AND binding_id = $2`,
      [id, binding.id, binding.context_revision],
    );
    const attempt = previous.rows[0];
    if (attempt) {
      if (!attempt.live) return 410;
      if (attempt.state === "rejected") return 422;
      return ["transcribing", "dispatched"].includes(attempt.state) ? 202 : 410;
    }
    if (!(await quotaAvailable(client, binding.profile_id))) return 429;
    await expireProfileTurns(client, binding.profile_id);
    if (await activeTurn(client, binding.profile_id)) return 409;

    const recording = await client.query(
      `SELECT 1 FROM voice_attempts a JOIN voice_bindings b ON b.id = a.binding_id
       WHERE b.profile_id = $1 AND b.revoked_at IS NULL AND b.expires_at > now()
       AND a.state = 'transcribing' AND a.context_revision = $2 AND a.deadline > now() LIMIT 1`,
      [binding.profile_id, binding.context_revision],
    );
    if (recording.rowCount) return 409;

    const created = await client.query(
      `INSERT INTO voice_attempts (client_turn_id, binding_id, context_revision, state, deadline, call_message_id, call_id)
       VALUES ($1,$2,$3,'transcribing',now() + make_interval(secs => $4),$5,$6) ON CONFLICT DO NOTHING`,
      // A device note can record for 90 seconds before it starts transcription.
      [
        id,
        binding.id,
        binding.context_revision,
        voiceNote ? 170 : callId ? 125 : 85,
        callId ? callMessageId : null,
        callId ?? null,
      ],
    );
    if (!created.rowCount) return 404;
    await client.query(
      `UPDATE voice_attempts SET state = 'cancelled'
       WHERE binding_id = $1 AND client_turn_id <> $2 AND state = 'dispatched' AND deadline > now()`,
      [binding.id, id],
    );
    return 201; // Internal signal. The API acknowledges after transcription and dispatch.
  });
}

export async function finishTranscription(
  hash: Buffer,
  id: string,
  result: Question | false | null,
  deviceAlerts = false,
  voiceNote = false,
) {
  const turn = await transaction(async (client) => {
    const binding = await liveBinding(client, hash);
    if (!binding) return { status: 404 } as const;
    // Only the exact unexpired reservation created before bedtime can
    // complete. The gateway closes the microphone to any new requests.
    const attempt = await client.query<{ id: string }>(
      `SELECT id FROM voice_attempts WHERE client_turn_id = $1 AND binding_id = $2
       AND state = 'transcribing' AND context_revision = $3 AND deadline > now()`,
      [id, binding.id, binding.context_revision],
    );
    if (!attempt.rowCount) return { status: 410 } as const;
    const managedId = attempt.rows[0].id;

    const provider = directTurnScope(binding.profile_id);
    let status = result === null ? 422 : 503;
    let state = result === null ? "rejected" : "failed";
    if (result) {
      await expireProfileTurns(client, binding.profile_id);
      if (await activeTurn(client, binding.profile_id)) {
        await client.query("UPDATE voice_attempts SET state='cancelled' WHERE id=$1", [managedId]);
        return { status: 409 } as const;
      }
      const inserted = await insertManagedTurn(client, {
        id: managedId,
        profileId: binding.profile_id,
        conversationId: binding.conversation_id,
        revision: binding.context_revision,
        question: result,
        sessionId: provider,
        voiceAttemptId: managedId,
        deviceAlerts,
        voiceNote,
      });
      status = inserted ? 202 : 409;
      if (inserted) state = "dispatched";
    }
    await client.query(
      `UPDATE voice_attempts SET state = $2,
       deadline = CASE WHEN $3 AND $2 = 'dispatched' THEN now() + interval '185 seconds' ELSE deadline END
       WHERE id = $1`,
      [managedId, state, voiceNote],
    );
    return state === "dispatched"
      ? {
          status,
          mode: binding.conversation_mode,
          profileId: binding.profile_id,
          sessionId: provider,
          managedId,
          activeAlerts: deviceAlerts ? binding.active_alerts : undefined,
        }
      : { status };
  });
  if (turn.mode === "managed" && turn.profileId && turn.managedId && result) {
    // Run alongside the answer. History retries an unfinished check after a restart.
    void transcriptDisplays(scopedDb(turn.profileId), turn.profileId, [
      {
        id: turn.managedId,
        kind: "question",
        value: result,
        display: null,
        memberInput: "spoken",
      },
    ]).catch(() => console.warn("Spoken transcript review deferred"));
  }
  return turn;
}

export const spokenProjectReceipt = "I’ve got your request. You can follow along in the web app.";

type WorkReceipt = {
  acknowledged?: boolean;
  project?: ProjectStatus | null;
  media?: MediaStatus | null;
  media_receipt?: boolean;
};

export function publishedVoiceAnswer(
  mode: ConversationMode,
  original: string | null,
  reviewed: string | null,
  work: WorkReceipt = {},
) {
  if (!original) return;
  const approved = mode === "managed" ? (reviewed ?? familyReviewUnavailable) : original;
  let answer = spokenRecipeReceipt(approved) ?? approved;
  // Only the accepted parent has a workspace child. A steering instruction,
  // thread opening or model-written promise is not a handoff.
  if (mode === "managed" && approved === original) {
    const { project, media, media_receipt } = work;
    if (project) {
      // Keep the reviewed, personal acknowledgement for an accepted
      // request. A later change in state takes precedence over the promise.
      if (project.stage === "queued" && !project.file)
        answer = work.acknowledged ? approved : spokenProjectReceipt;
      else if (!work.acknowledged || project.stage !== "running") answer = projectMessage(project);
    } else if (media || media_receipt) {
      const current = mediaAnswer(approved, media, media_receipt);
      const recipe = spokenRecipeReceipt(current);
      answer = recipe ? recipe + " " + (media ? mediaMessage(media) : missingMedia) : current;
    }
  }
  return isFamilyAnswer(answer) ? answer : undefined;
}

type SpeechSettings = { mode?: ConversationMode; voice?: VoicePreset; speed?: number };
export function voiceReplyMatches(
  reply: SpeechSettings & { status: number; answer?: string },
  rendition: SpeechSettings & { text: string },
) {
  return (
    reply.status === 200 &&
    reply.answer === rendition.text &&
    reply.mode === rendition.mode &&
    reply.voice === rendition.voice &&
    reply.speed === rendition.speed
  );
}

export async function voiceReply(
  hash: Buffer,
  id: string,
  { duringPlayback = false, acceptedRequest = false } = {},
) {
  const result = await transaction(async (client) => {
    if (!(await setDeviceScope(client, hash))) return null;
    return client.query<
      WorkReceipt & {
        profile_id: string;
        attempt_id: string;
        deadline: Date;
        state: string;
        status: string | null;
        live: boolean;
        answer: string | null;
        family_display_answer: string | null;
        conversation_mode: import("./conversation-mode").ConversationMode;
        voice_preset: VoicePreset;
        voice_speed: number;
        avatar_preset: AvatarPreset;
        wake_ms: number;
        delivery_ms: number;
        reasoning_ms: number;
      }
    >(
      `SELECT p.id AS profile_id, a.id AS attempt_id, a.deadline, a.state, t.status, t.answer, t.family_display_answer, p.conversation_mode, p.voice_preset, p.voice_speed, p.avatar_preset,
       t.tool_outcomes @> '[{"tool":"project","acknowledged":true}]'::jsonb AS acknowledged,
       (SELECT ${projectDetailsSql} FROM turns j
          JOIN conversations c ON c.id=j.conversation_id AND c.profile_id=j.profile_id
          WHERE j.origin_turn_id=t.id AND j.profile_id=p.id AND j.workspace_turn
            AND j.context_revision=p.context_revision) AS project,
       ${directMediaStatusSql} AS media,${directMediaReceiptSql} AS media_receipt,
       round(extract(epoch from (t.input_sent_at - t.created_at))*1000)::int AS wake_ms,
         round(extract(epoch from (t.context_at - t.input_sent_at))*1000)::int AS delivery_ms,
         round(extract(epoch from (t.answered_at - t.context_at))*1000)::int AS reasoning_ms,
         (a.deadline > now() OR ($3 AND t.status = 'complete')) AND a.context_revision = p.context_revision
         AND t.reply_withdrawn_at IS NULL AND NOT coalesce(t.private_google,false)
         AND ($4 OR NOT public.sammy_quiet_now(p.id))
         AND (t.status IS DISTINCT FROM 'running' OR t.deadline > now()) AS live
       FROM voice_bindings b JOIN profiles p ON p.id = b.profile_id
       JOIN voice_attempts a ON a.binding_id = b.id AND a.client_turn_id = $2
       LEFT JOIN turns t ON t.voice_attempt_id = a.id AND t.profile_id = b.profile_id
         AND t.conversation_id = b.conversation_id AND t.context_revision = a.context_revision
       WHERE b.token_hash = $1 AND b.revoked_at IS NULL AND b.expires_at > now()`,
      [hash, id, duringPlayback, acceptedRequest],
    );
  });
  const record = result?.rows[0];
  if (!record) return { status: 404 };
  if (!record.live || record.state === "cancelled" || record.state === "failed") return { status: 410 };
  if (record.state === "rejected") return { status: 422 };
  if (record.state === "transcribing" || record.status === "running") return { status: 202 };
  const answer = publishedVoiceAnswer(
    record.conversation_mode,
    record.answer,
    record.family_display_answer,
    record,
  );
  if (record.status === "complete" && answer) {
    return {
      status: 200,
      profileId: record.profile_id,
      attemptId: record.attempt_id,
      deadline: record.deadline,
      answer,
      projectReceipt: record.project?.stage === "queued" && answer === spokenProjectReceipt,
      voice: record.voice_preset,
      mode: record.conversation_mode,
      speed: record.voice_speed,
      avatar: record.avatar_preset,
      wake: record.wake_ms,
      delivery: record.delivery_ms,
      reasoning: record.reasoning_ms,
    };
  }
  return { status: 410 };
}

export async function recordInterruptedPlayback(hash: Buffer, id: string, playedMs: number) {
  await transaction(async (client) => {
    const binding = await liveBinding(client, hash);
    if (!binding) return;
    const outcome = {
      tool: "voice_playback",
      outcome: `Playback was interrupted after ${playedMs} ms. The member may have missed the rest of this answer.`,
    };
    await client.query(
      `UPDATE turns t SET tool_outcomes=t.tool_outcomes || $4::jsonb
      FROM voice_attempts a WHERE t.voice_attempt_id=a.id AND a.client_turn_id=$1 AND a.binding_id=$2
      AND t.profile_id=$3 AND t.status='complete' AND NOT t.tool_outcomes @> '[{"tool":"voice_playback"}]'::jsonb`,
      [id, binding.id, binding.profile_id, JSON.stringify([outcome])],
    );
  });
}

export async function cancelVoice(hash: Buffer, id: string) {
  return transaction(async (client) => {
    const binding = await liveBinding(client, hash);
    if (!binding) return { status: 404 } as const;
    const attempt = await client.query<{ id: string; state: string }>(
      "SELECT id, state FROM voice_attempts WHERE client_turn_id = $1 AND binding_id = $2",
      [id, binding.id],
    );
    if (attempt.rowCount) {
      const managedId = attempt.rows[0].id;
      await client.query("UPDATE voice_attempts SET state = 'cancelled' WHERE id = $1", [managedId]);
      if (attempt.rows[0].state === "dispatched") {
        const run = await client.query<{ session_id: string; provider_run_id: string | null }>(
          `UPDATE turns SET status = 'cancelled' WHERE voice_attempt_id = $1 AND profile_id = $2
           AND conversation_id = $3 AND status IN ('pending','running') RETURNING session_id, provider_run_id`,
          [managedId, binding.profile_id, binding.conversation_id],
        );
        if (run.rows[0]) return { status: 204, run: run.rows[0] } as const;
      }
    } else if (await quotaAvailable(client, binding.profile_id)) {
      await client.query(
        `INSERT INTO voice_attempts (client_turn_id,binding_id,context_revision,state)
         VALUES ($1,$2,$3,'cancelled') ON CONFLICT DO NOTHING`,
        [id, binding.id, binding.context_revision],
      );
    } else {
      return { status: 429 } as const;
    }
    return { status: 204 } as const;
  });
}
