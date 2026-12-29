import { transaction } from "../lib/db";
import { setDeviceScope } from "../lib/db-scope";
import type { ConversationMode } from "../lib/conversation-mode";
import type { AvatarPreset, VoicePreset } from "../lib/voice-presets";

// Resolve the current profile, binding and quiet window on every admission.
// sammy_device_profile also checks the household and profile device grants.
export function pairedDevice(hash: Buffer) {
  return transaction(async (client) => {
    const profile = await setDeviceScope(client, hash);
    if (!profile) return null;
    const {
      rows: [row],
    } = await client.query<{
      id: string;
      conversation_id: string;
      avatar_preset: AvatarPreset;
      conversation_mode: ConversationMode;
      voice_speed: number;
      voice_preset: VoicePreset;
      device_context_revision: number;
      stream_notes: boolean;
      note_stream_revision: number;
      quiet: boolean;
      changes_at: Date | null;
      resumes: string | null;
    }>(
      `SELECT b.id, b.conversation_id, p.avatar_preset, p.conversation_mode, p.voice_speed, p.voice_preset,
        p.device_context_revision, p.stream_notes, p.note_stream_revision, schedule.quiet, schedule.changes_at, schedule.resumes
       FROM voice_bindings b JOIN profiles p ON p.id=b.profile_id
       CROSS JOIN public.sammy_quiet_window() schedule
       WHERE b.token_hash=$1 AND b.revoked_at IS NULL AND b.expires_at>now()`,
      [hash],
    );
    if (!row || row.conversation_mode !== "managed") return null;
    return {
      profile,
      deviceContextRevision: row.device_context_revision,
      quiet: row.quiet,
      streamNotes: row.stream_notes,
      noteStreamRevision: row.note_stream_revision,
      ...(row.changes_at && { quietChange: row.changes_at.getTime(), resumes: row.resumes }),
      mode: row.conversation_mode,
      conversationId: row.conversation_id,
      binding: row.id,
      avatar: row.avatar_preset,
      speed: row.voice_speed,
      voice: row.voice_preset,
    };
  });
}
