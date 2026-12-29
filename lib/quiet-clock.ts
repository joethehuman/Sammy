// Preserve every minute in the household's local wall clock, including
// schedules entered before the 12-hour picker was added.
export function splitClock(time: string) {
  const [hours, minute] = time.split(":");
  return { hour: String(Number(hours) % 12 || 12), minute, period: Number(hours) < 12 ? "AM" : "PM" };
}

export function joinClock({ hour, minute, period }: ReturnType<typeof splitClock>) {
  const hours = (Number(hour) % 12) + (period === "PM" ? 12 : 0);
  return String(hours).padStart(2, "0") + ":" + minute;
}
