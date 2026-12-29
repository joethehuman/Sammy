import type { Allowed } from "./household-access";
import type { ModelSettings } from "./household-models";
import {
  enrollmentColumns,
  installation,
  profileFeatures,
  restrictToInstallation,
  type Enrollment,
} from "./installation";
import { activePreferences } from "./owner-instructions";
import type { ActivePreferences } from "./instruction-preferences";
import { deviceGameTurn, type GameDirective, type GameRequestContext } from "./handheld/device-game-turn";
import { questionsOff } from "./handheld/twenty-questions";
import type { DeviceRequest } from "./handheld/turn-intent";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { scopedDb } from "./db-scope";
import { liveThreadContext } from "./device-thread-context";
import { memberProfile, conversationProfileColumns, type ConversationProfile } from "./profile-identity";
import { memberTime } from "./member-time";
import { familyToolsAvailable } from "./family-context";
import { familyQuestion } from "./family-policy";
import { transcriptDisplays } from "./family-transcript-display";
import { runFamilyModelTurn } from "./family-model-turn";
import { recordReplyReview } from "./reply-review-history";
import type { WithdrawnReply } from "./rolling-reply-review";
import { cancelVoice, finishTranscription, liveBinding, reserveVoice, voiceReply } from "./voice-turn";

type Binding = NonNullable<Awaited<ReturnType<typeof liveBinding>>>;
type SpeechState = "streaming" | "complete" | "interrupted" | "withdrawn";

export class DeviceCallAccessExpired extends Error {}
export class DeviceRequestBusy extends Error {}

async function deviceScope(client: PoolClient, hash: Buffer, existingCall = false) {
  const binding = await liveBinding(client, hash);
  if (!binding || (!existingCall && binding.quiet) || binding.conversation_mode !== "managed")
    throw new DeviceCallAccessExpired("Device access expired");
  return binding;
}

async function activeCall(client: PoolClient, binding: Binding, id: string, allowEnded = false) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM device_calls WHERE id=$1 AND binding_id=$2 AND profile_id=$3 AND conversation_id=$4
     AND context_revision=$5 AND ($6 OR (ended_at IS NULL AND lease_until>now())) FOR UPDATE`,
    [id, binding.id, binding.profile_id, binding.conversation_id, binding.context_revision, allowEnded],
  );
  if (!rowCount) throw new DeviceCallAccessExpired("Call expired");
}

// Replacing the transport cannot extend the call lease, revive an ended
// call or start a new one. Check the current profile revision and schedule.
export async function validateCallHandoff(hash: Buffer, id: string) {
  await transaction(async (client) => activeCall(client, await deviceScope(client, hash), id));
}

export async function startDeviceCall(hash: Buffer, id: string): Promise<ActivePreferences | void> {
  return transaction(async (client) => {
    const b = await deviceScope(client, hash);
    // A gateway restart can leave an unfinished call. A fresh start supersedes it.
    const previous = await client.query<{ id: string }>(
      "SELECT id FROM device_calls WHERE binding_id=$1 AND ended_at IS NULL AND id<>$2",
      [b.id, id],
    );
    for (const row of previous.rows) await finishCall(client, row.id, "replaced");
    const inserted = await client.query(
      `INSERT INTO device_calls(id,profile_id,conversation_id,binding_id,context_revision)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
      [id, b.profile_id, b.conversation_id, b.id, b.context_revision],
    );
    if (!inserted.rowCount) throw new Error("Call ID already used");
    return activePreferences(client);
  });
}

async function clearRound(client: PoolClient, id: string) {
  return client.query(
    `UPDATE voice_bindings b SET twenty_questions=NULL FROM device_calls c
    WHERE c.id=$1 AND c.binding_id=b.id AND b.twenty_questions->>'talk' = c.id::text`,
    [id],
  );
}

async function finishCall(client: PoolClient, id: string, reason: string) {
  await clearRound(client, id);
  // An unreviewed assistant draft cannot become part of approved context after a crash.
  await client.query(
    `UPDATE device_call_messages SET state=CASE WHEN role='assistant' THEN 'withdrawn' ELSE 'interrupted' END,
    body=CASE WHEN role='assistant' THEN 'Response removed.' ELSE body END
    WHERE call_id=$1 AND state='streaming'`,
    [id],
  );
  await client.query(
    "UPDATE device_calls SET ended_at=clock_timestamp(),end_reason=$2 WHERE id=$1 AND ended_at IS NULL",
    [id, reason.slice(0, 100)],
  );
}

export async function endDeviceCall(hash: Buffer, id: string, reason: string) {
  await transaction(async (client) => {
    const binding = await liveBinding(client, hash);
    if (!binding) return;
    const result = await client.query("SELECT 1 FROM device_calls WHERE id=$1 AND binding_id=$2", [
      id,
      binding.id,
    ]);
    if (result.rowCount) await finishCall(client, id, reason);
  });
}

// A chooser is a question, never a game action. A late title that
// completes it gets one separate reservation on the same speech line.
function callRequestId(callId: string, messageId: string, completesPrompt = false) {
  const key = createHash("sha256").update(callId).update("\0").update(messageId);
  if (completesPrompt) key.update("\0selection");
  const hex = key.digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "5" + hex.slice(13, 16),
    "8" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

// Live has moved on. Record the delivery decision on the original turn.
// Keep the last tool receipt intact and let history apply its usual review,
// withdrawal and attachment checks to the full answer.
export async function recordUnspokenAnswer(
  hash: Buffer,
  callId: string,
  messageId: string,
  completesPrompt = false,
) {
  await transaction(async (client) => {
    const b = await deviceScope(client, hash, true);
    await activeCall(client, b, callId, true);
    const playback = {
      tool: "voice_playback",
      delivery: "thread",
      outcome: "Live could not relay this answer.",
    };
    await client.query(
      `UPDATE turns t SET tool_outcomes=$1::jsonb || t.tool_outcomes
      FROM sammy_call_requests r JOIN device_calls c ON c.id=r.call_id
      LEFT JOIN device_call_messages m ON m.id=r.message_id
      WHERE r.call_id=$2 AND r.request_message=$3 AND m.state IS DISTINCT FROM 'withdrawn'
        AND c.binding_id=$4 AND c.context_revision=$5 AND t.id=r.turn_id
        -- Legacy attempts may have only a speech ID. Use that fallback
        -- solely for an unambiguous original request on that line.
        AND (r.client_turn_id=$8 OR (NOT r.tracked AND NOT $9 AND r.message_id IS NOT NULL
          AND r.client_turn_id<>public.sammy_call_request_key($2,$3,true)
          AND NOT EXISTS (SELECT FROM voice_attempts other WHERE other.binding_id=$4
            AND other.context_revision=$5 AND other.call_message_id=$3 AND other.id<>r.turn_id)))
        AND t.profile_id=$6 AND t.conversation_id=$7 AND t.context_revision=$5
        AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND NOT t.voice_note
        AND (c.ended_at IS NULL OR t.answered_at<=c.ended_at)
        AND NOT t.tool_outcomes @> '[{"tool":"voice_playback","delivery":"thread"}]'`,
      [
        JSON.stringify([playback]),
        callId,
        messageId,
        b.id,
        b.context_revision,
        b.profile_id,
        b.conversation_id,
        callRequestId(callId, messageId, completesPrompt),
        completesPrompt,
      ],
    );
  });
}

async function checkMemberSpeech(profile: string, id: string, text: string) {
  await transcriptDisplays(scopedDb(profile), profile, [
    { id, kind: "callQuestion", value: text, display: null, memberInput: "spoken" },
  ]);
}

export async function saveDeviceSpeech(
  hash: Buffer,
  callId: string,
  id: string,
  role: "assistant" | "user",
  text: string,
  state: SpeechState,
  review?: { question: string; reply: WithdrawnReply },
  receipt?: { message: string; selection?: boolean },
  approved = false,
) {
  const body = state === "withdrawn" ? "Response removed." : text.slice(0, 32000);
  const profile = await transaction(async (client) => {
    // An admitted answer can finish, including a later review withdrawal.
    const b = await deviceScope(client, hash, true);
    await activeCall(client, b, callId, state === "withdrawn");
    const result = await client.query(
      `INSERT INTO device_call_messages AS m(id,call_id,role,body,state,reply_request_id,reply_approved)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET body=excluded.body,state=excluded.state,
      reply_request_id=coalesce(m.reply_request_id,excluded.reply_request_id),reply_approved=excluded.reply_approved
      WHERE m.call_id=excluded.call_id AND m.role=excluded.role AND m.state<>'withdrawn'
       AND (excluded.state='withdrawn' OR (m.state='streaming' AND
         (excluded.state<>'streaming' OR length(excluded.body)>=length(m.body))))
       AND (m.body,m.state) IS DISTINCT FROM (excluded.body,excluded.state)`,
      [
        id,
        callId,
        role,
        body,
        state,
        receipt ? callRequestId(callId, receipt.message, receipt.selection) : null,
        role === "assistant" && state === "complete" && approved,
      ],
    );
    if (
      review &&
      state === "withdrawn" &&
      role === "assistant" &&
      (result.rowCount ||
        (
          await client.query(
            "SELECT 1 FROM device_call_messages WHERE id=$1 AND call_id=$2 AND role='assistant' AND state='withdrawn'",
            [id, callId],
          )
        ).rowCount)
    ) {
      await recordReplyReview(
        client,
        { id, profile: b.profile_id, source: "call" },
        review.question,
        review.reply,
      );
    }
    if (result.rowCount) return b.profile_id;
  });
  if (profile && role === "user" && (state === "complete" || state === "interrupted") && body.trim())
    void checkMemberSpeech(profile, id, body).catch(() =>
      console.warn("Call member transcript review deferred"),
    );
}

export async function deviceContext(hash: Buffer, excludeCallId?: string, previous?: string) {
  return transaction(async (client) => {
    const b = await deviceScope(client, hash, Boolean(excludeCallId));
    if (excludeCallId) {
      await activeCall(client, b, excludeCallId);
      await client.query("UPDATE device_calls SET lease_until=now()+interval '45 seconds' WHERE id=$1", [
        excludeCallId,
      ]);
    }
    const {
      rows: [settings],
    } = await client.query<
      ConversationProfile &
        Enrollment &
        Allowed & {
          memory_edited_at: Date | null;
          models: ModelSettings;
          memory_enabled: boolean;
        }
    >(
      `SELECT ${conversationProfileColumns},nullif(p.memory_edited_at,'-infinity') AS memory_edited_at,
        ${profileFeatures},memory_enabled,public.sammy_household_models() AS models,${enrollmentColumns}
        FROM profiles p WHERE p.id=$1`,
      [b.profile_id],
    );
    const services = installation(settings.models, settings);
    const { allow_workspace, allow_web, allow_images, allow_weather, allow_location, memory_enabled } =
      restrictToInstallation(settings, services);
    const { localDate, localTime } = memberTime(settings.zone, settings.instant);
    const { tools, capabilities } = await familyToolsAvailable(client, b.profile_id, {
      allow_workspace,
      allow_web,
      allow_images,
      memory_enabled,
      allow_location,
      allow_weather,
      services,
      voice: true,
      device_alerts: true,
      conversation_id: b.conversation_id,
      context_revision: b.context_revision,
    });
    const available = [...Object.keys(tools), ...(capabilities.project ? ["project"] : [])];
    return liveThreadContext(
      client,
      b,
      {
        allow_workspace,
        memory_enabled,
        memory_edited_at: settings.memory_edited_at,
        memberProfile: memberProfile(settings, localDate),
        localDate,
        localTime,
        activeAlerts: b.active_alerts,
      },
      excludeCallId,
      previous,
      available,
    );
  });
}

export const reserveDeviceNote = (hash: Buffer, id: string) =>
  reserveVoice(hash, id, { managedOnly: true, voiceNote: true });

async function runDeviceRequest(
  hash: Buffer,
  id: string,
  text: string,
  signal: AbortSignal,
  callId: string | undefined,
  preview?: (text: string, final: boolean) => void,
  reviewDeclined?: () => void,
  onGame?: (event: GameDirective) => void,
  onAccepted?: () => void,
  gameContext?: GameRequestContext,
  onAlert?: () => void,
  route?: DeviceRequest,
  onProjectReceipt?: () => void,
) {
  const isNote = callId === undefined;
  const turn = await finishTranscription(hash, id, familyQuestion(text), true, isNote);
  if (turn.status === 409) throw new DeviceRequestBusy();
  if (turn.mode !== "managed" || !turn.managedId || !turn.profileId || !turn.sessionId)
    throw new Error("Device request unavailable");
  try {
    onAccepted?.();
    const scope = { id: turn.managedId, profileId: turn.profileId, sessionId: turn.sessionId };
    // A sent recording already has a complete turn and history. Sammy
    // chooses from the same tools as chat plus this device's games.
    // An explicit device request (e.g. a timer) has its own action and reply.
    // Retire only this call's round, without submitting a second request.
    if (callId && route && route !== "game" && gameContext?.available.questionsRound === "active") {
      const cleared = await transaction(async (client) => {
        await deviceScope(client, hash, true);
        return clearRound(client, callId);
      });
      if (cleared.rowCount) onGame?.({ game: questionsOff });
    }
    const allowGame = isNote || route === "game" || !gameContext?.plan || gameContext.plan.kind === "uncertain";
    const game =
      allowGame && onGame
        ? await deviceGameTurn(scope, hash, text, callId, signal, onGame, gameContext)
        : undefined;
    if (!game?.immediate) {
      await runFamilyModelTurn(scope, {
        interaction: isNote ? "device-note" : "device-call",
        signal,
        preview,
        reviewDeclined,
        instructions: game?.instructions,
        deviceActions: game?.deviceActions,
        takeDeviceAction: game?.takeDeviceAction ?? (() => false),
        prepareSpeech: () => {},
        plan: gameContext?.plan,
        replaced: gameContext?.replaced,
        activeAlerts: turn.activeAlerts,
        onAlert,
        write: gameContext?.write,
      });
    }
    await game?.finish();
    const reply = await voiceReply(hash, id, { acceptedRequest: true });
    if (!reply.answer) throw new Error("Device reply unavailable");
    if (isNote && reply.projectReceipt) onProjectReceipt?.();
    return reply.answer;
  } catch (error) {
    await cancelVoice(hash, id);
    throw error;
  }
}

export async function submitDeviceNote(
  hash: Buffer,
  id: string,
  text: string,
  signal: AbortSignal,
  preview?: (text: string, final: boolean) => void,
  reviewDeclined?: () => void,
  onGame?: (event: GameDirective) => void,
  onAccepted?: () => void,
  gameContext?: GameRequestContext,
  onAlert?: () => void,
  onProjectReceipt?: () => void,
) {
  return runDeviceRequest(
    hash,
    id,
    text,
    signal,
    undefined,
    preview,
    reviewDeclined,
    onGame,
    onAccepted,
    gameContext,
    onAlert,
    undefined,
    onProjectReceipt,
  );
}

export async function delegateDeviceCall(
  hash: Buffer,
  callId: string,
  delegationId: string,
  question: string,
  onGame?: (event: GameDirective) => void,
  gameContext?: GameRequestContext,
  onAlert?: () => void,
  route?: DeviceRequest,
) {
  const id = callRequestId(callId, delegationId, route === "game" && gameContext?.completesPrompt);
  const reserved = await reserveVoice(hash, id, { managedOnly: true, callId, callMessageId: delegationId });
  if (reserved === 202) return (await voiceReply(hash, id)).answer ?? "This request is already in progress.";
  const busy = "I’m still handling another request. This one didn’t start. Please try again in a moment.";
  if (reserved === 409) return busy;
  if (reserved !== 201) throw new Error("Cannot start device request");
  // Accepted work belongs to the thread and can finish after the member hangs up.
  try {
    return await runDeviceRequest(
      hash,
      id,
      question,
      AbortSignal.timeout(120000),
      callId,
      undefined,
      undefined,
      onGame,
      undefined,
      gameContext,
      onAlert,
      route,
    );
  } catch (error) {
    if (error instanceof DeviceRequestBusy) return busy;
    throw error;
  }
}
