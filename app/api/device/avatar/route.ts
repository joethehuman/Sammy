import { transaction } from "../../../../lib/db";
import { setDeviceScope } from "../../../../lib/db-scope";
import { openAIVoices, type VoicePreset } from "../../../../lib/voice-presets";
import { voiceTokenHash } from "../../../../lib/voice-turn";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
  const bearer = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  if (!bearer) return new Response(null, { status: 404, headers });
  const hash = voiceTokenHash(bearer[1]);
  const alerts = new URL(request.url).searchParams.get("alerts") === "1";
  return transaction(async (client) => {
    const profile = await setDeviceScope(client, hash);
    if (!profile) return new Response(null, { status: 404, headers });
    if (!alerts) {
      const { rows } = await client.query<{ avatar_preset: string }>(
        "SELECT avatar_preset FROM profiles WHERE id=$1",
        [profile],
      );
      return new Response(rows[0]?.avatar_preset, { status: rows.length ? 200 : 404, headers });
    }
    const {
      rows: [board],
    } = await client.query<{
      voice_preset: VoicePreset;
      changes_at: Date | null;
      avatar: string;
      alarm_due: Date | null;
      timer_due: Date | null;
      now: Date;
      quiet: boolean;
      timer_seconds: number | null;
      alarm_clock: string;
      alarm_day: number;
    }>(
      `SELECT p.avatar_preset AS avatar,p.voice_preset,b.alarm_due,b.timer_due,b.timer_seconds,statement_timestamp() AS now,
        to_char(b.alarm_due AT TIME ZONE public.sammy_alert_zone(),'FMHH12:MI AM') AS alarm_clock,
        (b.alarm_due AT TIME ZONE public.sammy_alert_zone())::date -
          (statement_timestamp() AT TIME ZONE public.sammy_alert_zone())::date AS alarm_day,
        schedule.quiet,schedule.changes_at FROM profiles p JOIN voice_bindings b ON b.profile_id=p.id
       CROSS JOIN public.sammy_quiet_window() schedule
       WHERE p.id=$1 AND b.token_hash=$2 AND b.revoked_at IS NULL AND b.expires_at>now()`,
      [profile, hash],
    );
    if (!board) return new Response(null, { status: 404, headers });
    const now = board.now.getTime();
    const remaining = [board.alarm_due, board.timer_due].flatMap((due) =>
      due && due.getTime() > now ? [due.getTime() - now] : [],
    );
    const ringing = (due: Date | null) =>
      due && !board.quiet && due.getTime() <= now && now - due.getTime() < 60_000 ? due.getTime() : 0;
    return Response.json(
      {
        avatar: board.avatar,
        timer: ringing(board.timer_due),
        alarm: ringing(board.alarm_due),
        feedbackVoice: openAIVoices[board.voice_preset],
        quiet: board.quiet,
        quietInMs: !board.quiet && board.changes_at ? Math.max(1, board.changes_at.getTime() - now) : 0,
        timerMs: Math.max(0, (board.timer_due?.getTime() ?? 0) - now),
        timerSeconds: board.timer_seconds ?? 0,
        alarmMs: Math.max(0, (board.alarm_due?.getTime() ?? 0) - now),
        alarmClock: board.alarm_clock,
        alarmDay: board.alarm_day === 0 ? "TODAY" : "TOMORROW",
        armed: remaining.length > 0,
        pollMs: Math.min(15_000, ...remaining),
      },
      { headers },
    );
  });
}
