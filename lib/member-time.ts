// Use one instant for the calendar and clock. The offset distinguishes the
// two occurrences of a repeated hour when daylight saving time ends.
export function memberTime(timeZone: string, at: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  }).formatToParts(at);
  const { year, month, day, weekday, hour, minute, timeZoneName } = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return {
    hour: Number(hour),
    localDate: `${year}-${month}-${day}`,
    localTime: `${weekday} ${hour}:${minute} ${timeZoneName} ${timeZone}`,
  };
}

export function chatGreeting(hour: number | undefined) {
  if (hour === undefined) return { hello: "Hey", when: "today" };
  if (hour < 5) return { hello: "Hey", when: "tonight" };
  if (hour < 12) return { hello: "Good morning", when: "this morning" };
  if (hour < 17) return { hello: "Good afternoon", when: "today" };
  return { hello: "Good evening", when: "tonight" };
}
