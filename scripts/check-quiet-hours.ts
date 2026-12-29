import assert from "node:assert/strict";
import { memoryHousehold } from "./fixtures/memory-household";
import { memberTime } from "../lib/member-time";

// Advance a supplied instant in the same function the handheld and web
// clients use. Leave the database server and system clocks alone.
const { owner, close } = await memoryHousehold();
const zone = "America/Los_Angeles";
try {
  const examples = [
    // Ordinary overnight, inclusive start, exclusive end.
    ["2026-01-10T04:59Z", "21:00", "07:00", false, "2026-01-10T05:00Z"],
    ["2026-01-10T05:00Z", "21:00", "07:00", true, "2026-01-10T15:00Z"],
    ["2026-01-10T15:00Z", "21:00", "07:00", false, "2026-01-11T05:00Z"],
    ["2026-01-10T15:00Z", null, null, false, null],
    // Spring. The clock moves directly from 01:59 to 03:00. A window
    // wholly inside the skipped hour starts tomorrow.
    ["2026-03-08T09:55Z", "02:10", "03:40", false, "2026-03-08T10:00Z"],
    ["2026-03-08T09:55Z", "21:00", "02:30", true, "2026-03-08T10:00Z"],
    ["2026-03-08T09:55Z", "02:10", "02:40", false, "2026-03-09T09:10Z"],
    ["2026-03-08T05:01Z", "21:00", "07:00", true, "2026-03-08T14:00Z"],
    // Fall. The same local time occurs twice, with a different offset.
    ["2026-11-01T08:00Z", "01:30", "02:15", false, "2026-11-01T08:30Z"],
    ["2026-11-01T08:45Z", "01:30", "02:15", true, "2026-11-01T09:00Z"],
    ["2026-11-01T09:00Z", "01:30", "02:15", false, "2026-11-01T09:30Z"],
    ["2026-11-01T09:45Z", "01:30", "02:15", true, "2026-11-01T10:15Z"],
    ["2026-11-01T08:45Z", "01:30:03", "01:40:01", false, "2026-11-01T09:30:03Z"],
    ["2026-11-01T08:10Z", "21:00", "07:00", true, "2026-11-01T15:00Z"],
  ] as const;
  for (const [now, from, to, active, next] of examples) {
    const {
      rows: [actual],
    } = await owner.query(
      `SELECT public.sammy_during_quiet(($1::timestamptz AT TIME ZONE $2)::time, $3, $4) AS quiet,
        public.sammy_next_quiet_change($1, $2, $3, $4) AS boundary`,
      [now, zone, from, to],
    );
    assert.deepEqual(actual, { quiet: active, boundary: next && new Date(next) }, [now, from, to].join(" "));
  }
  const first = memberTime(zone, new Date("2026-11-01T08:23Z"));
  const second = memberTime(zone, new Date("2026-11-01T09:23Z"));
  assert.equal(first.hour, second.hour);
  assert.notEqual(first.localTime, second.localTime);
  console.log(
    "Verified overnight and daylight-saving boundaries, including skipped and repeated quiet windows.",
  );
} finally {
  await close();
}
