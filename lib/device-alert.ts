import type { PoolClient } from "pg";
import type { Scope } from "./family-context";

function spokenDuration(seconds: number) {
  const units = [
    [3600, "hour"],
    [60, "minute"],
    [1, "second"],
  ] as const;
  return units
    .flatMap(([size, name]) => {
      const count = Math.floor(seconds / size);
      seconds %= size;
      return count ? [`${count} ${name}${count === 1 ? "" : "s"}`] : [];
    })
    .join(" and ");
}

const unchanged = (answer: string) => ({ answer, scheduleChanged: false });
const updated = (answer: string) => ({ answer, scheduleChanged: true });

export async function deviceAlert(client: PoolClient, scope: Scope, command: Record<string, unknown>) {
  const target = command.target;
  if (target !== "alarm" && target !== "timer") return unchanged("Did you want an alarm or a countdown timer?");
  const column = target === "alarm" ? "alarm_due" : "timer_due";
  const {
    rows: [board],
  } = await client.query<{
    id: string;
    due: Date | null;
    timer_seconds: number | null;
    zone: string;
    quiet_start: string | null;
    quiet_end: string | null;
    now: Date;
  }>(
    `SELECT b.id,b.${column} AS due,b.timer_seconds,public.sammy_alert_zone() AS zone,p.quiet_start,p.quiet_end,clock_timestamp() AS now
     FROM turns t JOIN voice_attempts a ON a.id=t.voice_attempt_id JOIN voice_bindings b ON b.id=a.binding_id
     JOIN profiles p ON p.id=b.profile_id WHERE t.id=$1 AND t.device_alerts AND b.profile_id=$2
     AND t.profile_id=b.profile_id AND t.conversation_id=b.conversation_id AND t.context_revision=p.context_revision
     AND b.revoked_at IS NULL AND b.expires_at>now() FOR UPDATE OF b`,
    [scope.id, scope.profileId],
  );
  if (!board?.zone) return unchanged("I couldn’t reach your device settings.");
  const active = board.due && board.due > board.now;
  const display = (date: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: board.zone,
      weekday: "long",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  if (command.operation === "status" || command.operation === "cancel") {
    if (!active) return unchanged(`There’s no ${target} running.`);
    if (command.operation === "status") {
      return unchanged(
        target === "alarm"
          ? `Your alarm is set for ${display(board.due!)}.`
          : `Your timer has ${spokenDuration(Math.ceil((board.due!.getTime() - board.now.getTime()) / 1000))} left.`,
      );
    }
    await client.query(
      `UPDATE voice_bindings SET ${column}=NULL${target === "timer" ? ",timer_seconds=NULL" : ""} WHERE id=$1`,
      [board.id],
    );
    return updated(`I cancelled your ${target}.`);
  }
  const adjusting = target === "timer" && command.operation === "adjust";
  const replacing = command.operation === "replace" || adjusting;
  if (replacing && !active) return unchanged(`There’s no ${target} running to change.`);
  if (!replacing && command.operation !== "set")
    return unchanged(`Would you like to set, check, or cancel your ${target}?`);
  if (active && !replacing)
    return unchanged(`You already have a ${target} running. You can cancel it to set another.`);
  let due: Date;
  let timerSeconds = 0,
    remaining = 0;
  if (target === "timer") {
    const seconds = command.seconds;
    if (
      typeof seconds !== "number" ||
      !Number.isSafeInteger(seconds) ||
      seconds === 0 ||
      Math.abs(seconds) > 86400 ||
      (!adjusting && seconds < 0)
    )
      return unchanged(
        adjusting
          ? "How much time should I add or subtract?"
          : "How long should the timer run? I can count down up to 24 hours.",
      );
    due = new Date((adjusting ? board.due! : board.now).getTime() + seconds * 1000);
    remaining = Math.ceil((due.getTime() - board.now.getTime()) / 1000);
    if (remaining <= 0) return unchanged("That would run out the timer. Would you like me to cancel it?");
    if (remaining > 86400) return unchanged("I can count down up to 24 hours.");
    timerSeconds = adjusting
      ? Math.min(86400, Math.max(remaining, (board.timer_seconds ?? 0) + seconds))
      : seconds;
  } else {
    if (
      typeof command.clock !== "string" ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(command.clock) ||
      !["today", "tomorrow", "next"].includes(String(command.day))
    )
      return unchanged("What time should I ring? Please include AM or PM.");
    // Match real instants to local wall time, including both occurrences in a fall-back hour.
    const {
      rows: [match],
    } = await client.query<{ due: Date }>(
      `SELECT instant AS due FROM generate_series(date_trunc('minute',$1::timestamptz)+interval '1 minute',
        $1::timestamptz+interval '50 hours',interval '1 minute') AS instant
       WHERE (instant AT TIME ZONE $2)::time=$3::time AND
       ((instant AT TIME ZONE $2)::date - ($1::timestamptz AT TIME ZONE $2)::date)
         BETWEEN CASE WHEN $4='tomorrow' THEN 1 ELSE 0 END AND CASE WHEN $4='today' THEN 0 ELSE 1 END
       ORDER BY instant LIMIT 1`,
      [board.now, board.zone, command.clock, command.day],
    );
    if (!match)
      return unchanged("That local time has passed or is skipped by the clock change. What other time works?");
    due = match.due;
  }
  if (board.quiet_start && board.quiet_end) {
    const at = new Intl.DateTimeFormat("en-GB", {
      timeZone: board.zone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(due);
    const quiet =
      board.quiet_start < board.quiet_end
        ? at >= board.quiet_start && at < board.quiet_end
        : at >= board.quiet_start || at < board.quiet_end;
    if (quiet) return unchanged("That falls during your household’s quiet hours. What other time works?");
  }
  if (target === "alarm") {
    await client.query("UPDATE voice_bindings SET alarm_due=$2 WHERE id=$1", [board.id, due]);
    return updated(`I set your alarm for ${display(due)}.`);
  }
  await client.query("UPDATE voice_bindings SET timer_due=$2,timer_seconds=$3 WHERE id=$1", [
    board.id,
    due,
    timerSeconds,
  ]);
  if (adjusting) {
    const seconds = Number(command.seconds);
    return updated(
      `I ${seconds > 0 ? "added" : "removed"} ${spokenDuration(Math.abs(seconds))}. Your timer has ${spokenDuration(remaining)} left.`,
    );
  }
  return updated(timerStarted(timerSeconds));
}

export function timerStarted(seconds: number) {
  if (seconds > 60 && seconds % 60) return `I started your timer for ${spokenDuration(seconds)}.`;
  const duration =
    seconds % 3600 === 0
      ? `${seconds / 3600}-hour`
      : seconds % 60 === 0
        ? `${seconds / 60}-minute`
        : `${seconds}-second`;
  return `I started your ${duration} timer.`;
}
