import assert from "node:assert/strict";
import test from "node:test";
import { memberProfile, profileGuidance, readProfileDetails } from "./profile-identity";
import { deviceContextChange } from "./device-thread-context";
import { boundedLiveContext, liveStartup } from "./handheld/live-startup";
import { sammyPersonality } from "./family-context";
import { chatGreeting, memberTime } from "./member-time";

const blank = { preferredName: null, genderOrPronouns: null, birthday: null, ageBand: null };

test("the new-thread greeting follows the transcript zone even on a UTC browser", (t) => {
  const previous = process.env.TZ;
  process.env.TZ = "UTC";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const zone = "America/Los_Angeles";
  const late = new Date("2026-12-20T06:04Z");
  assert.equal(late.getHours(), 6);
  assert.equal(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(late),
    "10:04 PM",
  );
  assert.deepEqual(chatGreeting(memberTime(zone, late).hour), { hello: "Good evening", when: "tonight" });
  for (const [utc, hello] of [
    ["12:59", "Hey"],
    ["13:00", "Good morning"],
    ["19:59", "Good morning"],
    ["20:00", "Good afternoon"],
    ["00:59", "Good afternoon"],
    ["01:00", "Good evening"],
  ])
    assert.equal(chatGreeting(memberTime(zone, new Date(`2026-12-20T${utc}Z`)).hour).hello, hello, utc);
});

test("the member clock follows midnight, the skipped hour and both repeated hours", () => {
  const clock = (iso: string) => memberTime("America/New_York", new Date(iso));
  assert.deepEqual(clock("2026-12-21T04:59Z"), {
    hour: 23,
    localDate: "2026-12-20",
    localTime: "Sunday 23:59 GMT-5 America/New_York",
  });
  assert.deepEqual(clock("2026-12-21T05:00Z"), {
    hour: 0,
    localDate: "2026-12-21",
    localTime: "Monday 00:00 GMT-5 America/New_York",
  });
  assert.equal(clock("2026-03-08T06:59Z").localTime, "Sunday 01:59 GMT-5 America/New_York");
  assert.equal(clock("2026-03-08T07:00Z").localTime, "Sunday 03:00 GMT-4 America/New_York");
  assert.equal(clock("2026-11-01T05:30Z").localTime, "Sunday 01:30 GMT-4 America/New_York");
  assert.equal(clock("2026-11-01T06:30Z").localTime, "Sunday 01:30 GMT-5 America/New_York");
});

test("optional details normalize and clear without changing the profile name", () => {
  const form = new FormData();
  assert.deepEqual(readProfileDetails(form), blank);
  form.set("preferredName", "  Re\u0301mi  ");
  form.set("genderOrPronouns", " they/them ");
  form.set("birthday", "2000-02-29");
  assert.deepEqual(readProfileDetails(form), {
    ...blank,
    preferredName: "Rémi",
    genderOrPronouns: "they/them",
    birthday: "2000-02-29",
  });
  for (const key of form.keys()) form.set(key, " ");
  assert.deepEqual(readProfileDetails(form), blank);
  assert.deepEqual(memberProfile({ name: "River", ...blank }, "2026-12-19"), { name: "River" });
});

test("a range can supply context without a birthday, kinship or an invented exact age", () => {
  const form = new FormData();
  for (const value of ["under 8", "8–12", "13+", ""]) {
    form.set("ageBand", value);
    const details = readProfileDetails(form);
    assert.ok(typeof details !== "string");
    assert.equal(details.ageBand, value || null);
    assert.deepEqual(memberProfile({ name: "River", ...details }, "2026-12-19"), {
      name: "River",
      ...(value && { ageBand: value }),
    });
  }
  form.set("ageBand", "under 8");
  form.set("birthday", "2019-04-18");
  assert.equal(typeof readProfileDetails(form), "string");
  form.delete("birthday");
  form.append("ageBand", "13+");
  assert.equal(typeof readProfileDetails(form), "string");
});

test("require a real calendar date, a supported age range and short single-line labels", () => {
  for (const [key, values] of Object.entries({
    birthday: [
      "12-20",
      "0000-02-20",
      "2027-2-3",
      "2024-03-00",
      "2026-02-29",
      "1900-02-29",
      "2026-04-31",
      "2026-13-10",
    ],
    preferredName: ["A".repeat(33), "A\nB", "N\0"],
    genderOrPronouns: ["T".repeat(33), "a\u2028b"],
    ageBand: ["Child", "8", "8-12", "13+\n", "all"],
  })) {
    const form = new FormData();
    for (const value of values) {
      form.set(key, value);
      assert.equal(typeof readProfileDetails(form), "string", value);
    }
    form.set(key, new Blob(["file"]));
    assert.equal(typeof readProfileDetails(form), "string");
  }
});

test("age and near birthdays follow the household calendar including year boundaries and leap years", () => {
  for (const [birthday, today, age, hint] of [
    ["2019-12-19", "2026-12-18", 6, "tomorrow"],
    ["2019-12-19", "2026-12-19", 7, "today"],
    ["2019-12-19", "2026-12-20", 7],
    ["2015-01-01", "2026-12-24", 11],
    ["2015-01-01", "2026-12-25", 11, "in 7 days"],
    ["2015-01-01", "2026-12-31", 11, "tomorrow"],
    ["2015-01-01", "2027-01-01", 12, "today"],
    ["1987-03-11", "2026-03-08", 38, "in 3 days"],
    ["1987-03-11", "2026-12-19", 39],
    ["2026-12-19", "2026-12-19", 0, "today"],
    ["2020-02-29", "2027-02-28", 6, "tomorrow"],
    ["2020-02-29", "2027-03-01", 7, "today"],
    ["2020-02-29", "2028-02-28", 7, "tomorrow"],
    ["2020-02-29", "2028-02-29", 8, "today"],
    ["2020-02-29", "2028-03-01", 8],
  ] as const) {
    const result = memberProfile({ name: "Robin", ...blank, birthday }, today);
    assert.deepEqual(result, { name: "Robin", age, ...(hint && { birthday: hint }) }, today);
  }
  // A household zone change must never disclose a negative age.
  assert.deepEqual(memberProfile({ name: "Robin", ...blank, birthday: "2026-12-20" }, "2026-12-19"), {
    name: "Robin",
  });
});

test("live startup keeps identity ahead of long history and replaces it completely on a change", async () => {
  const profile = { name: "Robin", preferredName: "Ro", age: 11, genderOrPronouns: "they/them" };
  const snapshot = JSON.stringify({
    tools: ["note"],
    memberProfile: profile,
    facts: [{ id: "old", text: "Call me Blue." }],
    history: Array.from({ length: 12 }, (_, i) => ({ id: String(i), answer: "☀".repeat(700) })),
  });
  const bounded = boundedLiveContext(snapshot);
  assert.ok(Buffer.byteLength(bounded) <= 7900);
  assert.deepEqual(JSON.parse(bounded).memberProfile, profile);
  assert.equal(JSON.parse(bounded).history.at(-1).id, "11");
  const start = liveStartup(await sammyPersonality(), snapshot, "balanced", 100);
  assert.ok(start.session.input[0].content[0].text.endsWith(bounded));
  assert.equal(start.session.instructions.split(profileGuidance).length, 2);
  assert.match(profileGuidance, /over conflicting memories or history/);
  assert.match(profileGuidance, /demonstrated understanding for depth.*Honor a requested level/);
  assert.match(profileGuidance, /reading level or requested audience never establishes or changes/);
  assert.match(profileGuidance, /Never infer family relationships or account privileges/);
  assert.doesNotMatch(start.session.instructions, /Robin|Blue|they\/them/);
  const cleared = JSON.stringify({ ...JSON.parse(snapshot), memberProfile: { name: "Robin" } });
  const update = deviceContextChange(snapshot, cleared);
  assert.equal(update.reset, false);
  assert.deepEqual(JSON.parse(update.profileUpdate!), { memberProfile: { name: "Robin" } });
  assert.equal(deviceContextChange(cleared, cleared).profileUpdate, undefined);
  const label = "🪼".repeat(32);
  const large = {
    name: label,
    preferredName: label,
    genderOrPronouns: label,
    age: 1000,
    birthday: "in 7 days",
  };
  const change = deviceContextChange("{}", JSON.stringify({ memberProfile: large }));
  assert.equal(change.reset, false);
  assert.deepEqual(JSON.parse(change.profileUpdate!).memberProfile, large);
  assert.ok(deviceContextChange("{}", JSON.stringify({ memberProfile: { name: "x".repeat(800) } })).reset);
});
