import { turnSettled } from "./turn-preview";
import { directTurnScope } from "./agent-binding";
import { runFamilyModelTurn } from "./family-model-turn";
import type { PoolClient } from "pg";
import type { Question } from "./family-policy";

export async function expireProfileTurns(client: PoolClient, profileId: string, foregroundOnly = false) {
  await client.query(
    `UPDATE turns SET status = 'failed' WHERE profile_id = $1 AND deadline <= now() AND status IN ('pending','running')
      ${foregroundOnly ? "AND origin_turn_id IS NULL" : ""}`,
    [profileId],
  );
}

type ManagedTurn = {
  locationTicket?: string;
  googleMemberId?: string;
  speakerName?: string;
  id: string;
  profileId: string;
  conversationId: string;
  revision: number;
  question: Question;
  sessionId: string;
  voiceAttemptId?: string;
  deviceAlerts?: boolean;
  voiceNote?: boolean;
  discussionFor?: string;
};

export async function insertManagedTurn(client: PoolClient, turn: ManagedTurn) {
  const result = await client.query(
    `INSERT INTO turns (id, profile_id, conversation_id, context_revision, question, status, session_id, voice_attempt_id, speaker_name, device_alerts, location_ticket, location_state, google_member_id, model_settings, voice_note,project_discussion_for,deadline)
     VALUES ($1,$2,$3,$4,$5,'running',$6,$7,$8,$9,$10,
       CASE WHEN $10::uuid IS NOT NULL THEN 'ready' END, $11,public.sammy_household_models(),$12,$13,clock_timestamp()+interval '2 minutes') ON CONFLICT DO NOTHING`,
    [
      turn.id,
      turn.profileId,
      turn.conversationId,
      turn.revision,
      turn.question,
      turn.sessionId,
      turn.voiceAttemptId ?? null,
      turn.speakerName ?? null,
      Boolean(turn.deviceAlerts),
      turn.locationTicket ?? null,
      turn.googleMemberId ?? null,
      Boolean(turn.voiceNote),
      turn.discussionFor ?? null,
    ],
  );
  return result.rowCount === 1;
}

export async function dispatchManagedTurn(profileId: string, sessionId: string, id: string) {
  if (sessionId !== directTurnScope(profileId)) return false;
  try {
    return await runFamilyModelTurn({ profileId, sessionId, id });
  } finally {
    turnSettled.emit(id);
  }
}
