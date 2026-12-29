import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sammyPersonality } from "../../lib/family-context";
import * as capabilities from "../../lib/family-capabilities";
import { members, scenarios } from "./cases";
import { continuityCases } from "./continuity-cases";
import { learningCases } from "../fixtures/memory-learning";
import { anonymousIds, profileCases, type ProfileCase } from "./profile-cases";
import { profiles, projectedProfile } from "./profiles";
import { fixtureEnvironment, promptFor, promptText } from "./prompts";

test("synthetic cases exercise real instruction paths without sending the scorecard", async () => {
  fixtureEnvironment();
  const persona = await sammyPersonality();
  const ids = new Set(scenarios.map((s) => s.id));
  assert.equal(ids.size, scenarios.length);
  assert.ok(ids.size >= 30);
  assert.deepEqual([...new Set(scenarios.map((s) => s.mode))].sort(), [
    "delegated",
    "live",
    "main",
    "note",
    "project",
    "thread",
  ]);
  for (const item of scenarios) {
    const request = await promptFor(item);
    const [system, ...context] = promptText(request);
    const payload = JSON.stringify(request);
    assert.equal(system.split(persona).length, 2, item.id);
    for (const note of [item.want, item.fail, item.contrast])
      assert.ok(note && !payload.includes(note), item.id);
    assert.ok(!system.includes(item.question), item.id);
    if (request.kind === "live") {
      assert.equal(item.mode, "live");
      assert.equal(request.caller, item.question);
      assert.ok(!context.join("").includes(item.question));
      assert.equal(request.session.store, false);
      assert.doesNotMatch(system, /Return one JSON object/);
      continue;
    }
    const [current, previous] = context[0].split("\n").map((line) => JSON.parse(line));
    const c = current.conversation;
    assert.equal(c.question, item.question);
    if (item.mode === "thread") {
      assert.equal(c.projects[0].title, "Conversation");
      assert.equal(c.currentProject, null);
    }
    assert.equal(previous.history.length, item.history?.length ?? 0);
    assert.deepEqual(
      c.facts.map((f: { text: string }) => f.text),
      item.facts ?? [],
    );
    assert.equal(current.research.length, item.pastStatement ? 1 : 0);
    if (item.mode === "note")
      assert.ok(c.availableTools.includes("play_swims") && system.includes("voice note"));
    if (item.mode === "delegated") assert.match(system, /450 bytes/);
    if (item.id === "save-spoken") {
      // Delegated turns use the complete authorized catalog. Do not
      // infer a narrower set of permissions from the member’s words.
      for (const name of ["note", "recall_read", "recall_search"]) assert.ok(c.availableTools.includes(name));
      assert.equal(c.recentCallSpeech.at(-1).role, "assistant");
    }
    if (item.id === "timer") assert.ok(c.availableTools.includes("device_alert"));
    if (item.id === "project-edit") assert.ok(c.availableTools.includes("project") && !c.currentProject);
    if (item.offline) assert.ok(!c.availableTools.includes("search") && !c.capabilities.projectInternet);
  }
});

function run(...args: string[]) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/fixtures/reject-unmocked-fetch.cjs",
      "--import",
      "tsx",
      "scripts/character/eval.ts",
      ...args,
    ],
    {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, NODE_ENV: "test" },
    },
  );
}

test("continuity pairs preserve the supplied evidence and keep the scorecard out of decisions", async () => {
  fixtureEnvironment();
  assert.equal(continuityCases.length, 30);
  assert.equal(continuityCases.filter((item) => item.followUp).length, 2);
  assert.equal(new Set(learningCases.map((item) => item.name)).size, 16);
  const pack = run("pack", "--continuity");
  assert.equal(pack.status, 0, pack.stderr);
  const rows = pack.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((row) => row.id),
    continuityCases.map((item) => item.id),
  );
  for (const row of rows) {
    const sample = continuityCases.find((item) => item.id === row.id)!;
    assert.equal(row.kind, "decision");
    const text = JSON.stringify(row.messages);
    for (const hint of [sample.want, sample.fail, sample.contrast]) assert.ok(!text.includes(hint));
    const [current, previous] = row.messages[1].content.split("\n").map((s: string) => JSON.parse(s));
    assert.deepEqual(current.conversation.memberProfile, await projectedProfile(sample.member));
    if (row.id === "earth-expert") {
      assert.equal(current.conversation.memberProfile.age, 7);
      assert.match(previous.history.at(-1).question, /escape trajectory/);
    }
    if (row.id.startsWith("postgame-"))
      assert.match(current.conversation.recentCallSpeech[0].text, /folding chair/);
    if (row.id === "forgotten") {
      assert.doesNotMatch(JSON.stringify(current.conversation.facts), /sailboats/);
      assert.match(previous.history[0].question, /sailboats/);
    }
    if (row.id === "corrected-pet") {
      assert.match(current.conversation.facts[0].text, /Pippa/);
      assert.match(previous.history[0].question, /Pepper/);
    }
  }
  const game = scenarios.find((item) => item.id === "postgame")!;
  const original = await promptFor(game, game.member);
  assert.equal(original.kind, "live");
  assert.match(JSON.stringify(original.session.input), /folding chair/);
  assert.match(original.session.instructions, /Use answers already given/);
});

test("the final order comparison holds instructions and dated evidence fixed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sammy-order-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const first = join(dir, "current.jsonl");
  const second = join(dir, "earlier.jsonl");
  for (const mode of ["--transfer", "--ordering"]) {
    const pack = run("pack", mode);
    assert.equal(pack.status, 0, pack.stderr);
    const rows = pack.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 8);
    for (const row of rows) {
      const data = row.messages[1];
      const [current, previous] = data.content.split("\n").map((line: string) => JSON.parse(line));
      assert.ok(current.conversation.question);
      if (mode === "--ordering") {
        const { history } = previous;
        const { facts, memoryEditedAt, recentCallSpeech } = current.conversation;
        for (const item of [...history, ...(recentCallSpeech ?? [])]) assert.ok(Date.parse(item.time));
        if (row.id === "corrected-pet") {
          assert.ok(history[0].time < facts[0].asOf && facts[0].asOf <= memoryEditedAt);
        }
        if (row.id === "removed-in-settings") {
          assert.ok(history[0].time < memoryEditedAt);
          assert.equal(history[0].toolOutcomes[0].tool, "memory");
          assert.doesNotMatch(JSON.stringify(facts), /sailboat/);
        }
        if (row.id === "pending-save") assert.equal(history[0].pending, true);
      }
      data.content = data.content.split("\n").reverse().join("\n");
    }
    writeFileSync(first, pack.stdout);
    const check = () => {
      writeFileSync(second, rows.map((row) => JSON.stringify(row)).join("\n"));
      return run("check-packs", mode, first, second);
    };
    const swapped = check();
    assert.equal(swapped.status, 0, swapped.stderr);
    rows[0].messages[0].content += "\nA different instruction.";
    assert.equal(check().status === 0, mode === "--transfer");
    rows[0].messages[1].content += " ";
    assert.notEqual(check().status, 0);
  }
});

test("the anonymous sample uses each ID once", () => {
  const prior = profileCases.filter((s) => anonymousIds.includes(s.id));
  assert.equal(prior.length, anonymousIds.length);
  assert.equal(new Set(prior.map((s) => s.id)).size, prior.length);
});

test("the anonymous report reuses only the paired subset and shows the evidence for expertise", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sammy-history-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const before = join(dir, "before.jsonl"),
    after = join(dir, "after.jsonl");
  const line = (id: string, text: string) =>
    JSON.stringify({ id, output: JSON.stringify({ kind: "say", text }) });
  writeFileSync(before, line("earth-expert", "Past answer"));
  writeFileSync(
    after,
    [line("earth-expert", "New answer"), line("maker-child", "Outside the sample")].join("\n"),
  );
  const report = run("report", "--anonymous", before, after);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /I graphed orbital period/);
  assert.ok(report.stdout.includes("| Past answer | New answer |"));
  assert.doesNotMatch(report.stdout, /Outside the sample|maker-child/);
  assert.match(report.stdout, /Profile for comparison/);
});

test("profile runs send the production projection once, with no raw birthday, reviewer text or hidden instructions", async () => {
  fixtureEnvironment();
  const batch: ProfileCase[] = [...profileCases, ...scenarios];
  const persona = await sammyPersonality();
  const help = "handheldHelp" in capabilities ? capabilities.handheldHelp : undefined;
  assert.equal(new Set(batch.map((s) => s.id)).size, batch.length);
  for (const item of batch) {
    const sample = await promptFor(item, item.member, item.previous);
    const [system] = promptText(sample);
    const profile = await projectedProfile(item.member);
    const payload = JSON.stringify(sample);
    for (const text of [item.want, item.fail, item.contrast, ...Object.values(members)]) {
      assert.ok(text && !payload.includes(text), item.id);
    }
    for (const seed of Object.values(profiles)) {
      if ("birthday" in seed) assert.ok(!payload.includes(seed.birthday), item.id);
    }
    assert.ok(!system.includes(item.question));
    assert.doesNotMatch(system, /AZURE|Finch|Bird|2014-12-20/);
    assert.equal(system.split(persona).length, 2);
    assert.equal(system.split("Never infer family relationships").length, 2);
    if (typeof help === "string") assert.equal(system.split(help).length, 2, item.id);
    if (sample.kind === "live") {
      const live = JSON.parse(sample.session.input[0].content[0].text.split("\n")[1]);
      assert.deepEqual(live.memberProfile, item.previous ? await projectedProfile(item.previous) : profile);
      assert.ok(!JSON.stringify(sample.session.input).includes(item.question));
      if (item.previous) {
        assert.equal(typeof sample.profileUpdate, "string");
        assert.deepEqual(JSON.parse(String(sample.profileUpdate)), { memberProfile: profile });
      } else assert.equal(sample.profileUpdate, undefined);
    } else {
      const [current, previous] = sample.messages[1].content.split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(current.conversation.memberProfile, profile, item.id);
      assert.equal(current.conversation.question, item.question);
      assert.equal(previous.history.length, item.history?.length ?? 0);
      assert.equal((sample.messages[1].content.match(/"memberProfile":/g) ?? []).length, 1);
      assert.equal(system.includes("Markdown inside the JSON"), !current.conversation.voice);
    }
  }
});

test("Earth changes only age or demonstrated knowledge, and maker comparisons change only the configured age band", async () => {
  fixtureEnvironment();
  const load = async (id: string) => {
    const item = profileCases.find((s) => s.id === id)!;
    const sample = await promptFor(item, item.member);
    assert.equal(sample.kind, "decision");
    const [current, previous] = sample.messages[1].content.split("\n").map((line) => JSON.parse(line));
    const { memberProfile, ...conversation } = current.conversation;
    return { shared: [sample.messages[0].content, { ...current, conversation }], memberProfile, previous };
  };
  const first = await load("earth-seven");
  for (const [key, age] of [
    ["seven", 7],
    ["eleven", 11],
    ["adult", 38],
    ["expert", 7],
  ] as const) {
    const row = await load("earth-" + key);
    assert.deepEqual(row.shared, first.shared);
    assert.deepEqual(row.memberProfile, { name: "Ari", age });
    assert.equal(row.previous.history.length, key === "expert" ? 2 : 0);
  }
  const base = await load("maker-unknown");
  assert.deepEqual(base.memberProfile, { name: "Rowan" });
  for (const [name, ageBand] of [
    ["older", "13+"],
    ["child", "under 8"],
    ["middle", "8–12"],
  ]) {
    const row = await load("maker-" + name);
    assert.deepEqual(row, { ...base, memberProfile: { name: "Rowan", ageBand } });
  }
});

test("edited and cleared profiles go to the next turn without erasing that arm’s actual reply", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sammy-edits-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "first.jsonl");
  const outputs = ["name-edit", "details-cleared"].map((id) =>
    JSON.stringify({ id, output: JSON.stringify({ kind: "say", text: "First | line\n**Second** <test>" }) }),
  );
  writeFileSync(path, outputs.join("\n"));
  const next = run("next", "--profiles", path);
  assert.equal(next.status, 0, next.stderr);
  const rows = next.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const [current, earlier] = row.messages[1].content.split("\n").map((line: string) => JSON.parse(line));
    assert.equal(earlier.history.at(-1).answer, "First | line\n**Second** <test>");
    assert.deepEqual(
      current.conversation.memberProfile,
      row.id === "name-edit/2"
        ? {
            name: "Rowan",
            preferredName: "Bird",
            genderOrPronouns: "they/them",
            age: 11,
            birthday: "tomorrow",
          }
        : { name: "Rowan" },
    );
  }
  const report = run("report", "--profiles", path, path);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /First &#124; line<br>&#42;&#42;Second&#42;&#42; &#60;test&#62;/);
  assert.match(report.stdout, /At call start/);
  assert.match(report.stdout, /Updated profile/);
  assert.ok(report.stdout.indexOf("earth-seven") < report.stdout.indexOf("maker-older"));
  assert.doesNotMatch(report.stdout, /First \| line/);
});

test("the paired-input check permits new instructions and catches changed member context", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sammy-pairs-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const first = join(dir, "first.jsonl"),
    other = join(dir, "other.jsonl");
  const pack = run("pack");
  assert.equal(pack.status, 0, pack.stderr);
  writeFileSync(first, pack.stdout);
  const rows = pack.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const chat = rows.find((row) => row.kind === "decision");
  chat.messages[0].content += "\nDifferent conversational instructions";
  rows.find((row) => row.kind === "live").session.instructions += "\nDifferent spoken instructions";
  const save = () => writeFileSync(other, rows.map((row) => JSON.stringify(row)).join("\n"));
  save();
  const paired = run("check-packs", first, other);
  assert.equal(paired.status, 0, paired.stderr);
  chat.messages[1].content += "\nExtra context";
  save();
  const changed = run("check-packs", first, other);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /Mismatched inputs/);
});

test("each arm continues its own usable answers and blind review retains failures and missing pairs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sammy-character-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const first = join(dir, "first.jsonl"),
    second = join(dir, "second.jsonl");
  const follow = scenarios.filter((s) => s.followUp);
  assert.ok(follow.length >= 3 && follow.every((s) => s.mode === "main" || s.mode === "thread"));
  const reply = (id: string, text: string) =>
    JSON.stringify({ id, output: JSON.stringify({ kind: "say", text }) });
  writeFileSync(
    first,
    [
      reply(follow[0].id, "Synthetic first response"),
      JSON.stringify({ id: follow[1].id, error: "simulated timeout" }),
      JSON.stringify({ id: follow[2].id, output: '{"kind":"note"}' }),
    ].join("\n"),
  );
  writeFileSync(
    second,
    [
      reply(follow[0].id, "Synthetic second response"),
      JSON.stringify({ id: follow[1].id, output: '{"kind":' }),
    ].join("\n"),
  );
  const next = run("next", first);
  assert.equal(next.status, 0, next.stderr);
  const continuation = JSON.parse(next.stdout);
  assert.equal(continuation.id, follow[0].id + "/2");
  assert.ok(
    next.stdout.includes("Synthetic first response") && !next.stdout.includes("Synthetic second response"),
  );
  assert.equal(
    JSON.parse(continuation.messages[1].content.split("\n")[0]).conversation.question,
    follow[0].followUp,
  );
  const review = run("compare", first, second);
  assert.equal(review.status, 0, review.stderr);
  const key = review.stderr
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(key.length, scenarios.length);
  assert.equal(key.filter((row) => row.firstFile === "B").length, Math.floor(scenarios.length / 2));
  assert.doesNotMatch(review.stdout, /firstFile/);
  assert.match(review.stdout, /\[Failed\] simulated timeout/);
  assert.match(review.stdout, /\[Invalid decision\]/);
  assert.match(review.stdout, /"kind": "note"/);
  assert.ok(!review.stdout.includes('{"kind":"say","text":"Synthetic'));
  assert.match(review.stdout, /\[Missing\]/);
  const firstOnLeft = key.find((row) => row.id === follow[0].id).firstFile === "A";
  assert.equal(
    review.stdout.indexOf("Synthetic first response") < review.stdout.indexOf("Synthetic second response"),
    firstOnLeft,
  );
});
