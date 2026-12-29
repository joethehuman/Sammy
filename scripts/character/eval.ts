// Generates inputs and blind review sheets locally. This command has no live mode.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { parsePrimaryAction } from "../../lib/primary-action";
import { members, scenarios as original } from "./cases";
import { continuityCases, orderingCases, transferCases } from "./continuity-cases";
import { anonymousIds, profileCases, type ProfileCase } from "./profile-cases";
import { projectedProfile, type Profile } from "./profiles";
import { fixtureEnvironment, projectId, promptFor, promptText, speechId } from "./prompts";

const [command = "plan", ...args] = process.argv.slice(2);
const continuity = args[0] === "--continuity";
const transfer = args[0] === "--transfer";
const ordering = args[0] === "--ordering";
const withProfiles = args[0] === "--profiles" || continuity || transfer || ordering;
const anonymous = args[0] === "--anonymous";
if (withProfiles || anonymous) args.shift();
assert(
  !args.some((s) => s.startsWith("--") && s !== "--text"),
  "Choose --profiles, --continuity, --transfer, --ordering or --anonymous immediately after the command.",
);
const full: ProfileCase[] = [...profileCases, ...original];
const scenarios: ProfileCase[] = ordering
  ? orderingCases
  : transfer
    ? transferCases
    : continuity
      ? continuityCases
      : withProfiles
        ? full
        : anonymous
          ? profileCases.filter((s) => anonymousIds.includes(s.id))
          : original;
const second = (s: ProfileCase) => s.id + "/2";
const turns = (s: ProfileCase) => (s.followUp ? [s.id, second(s)] : [s.id]);
const ids = scenarios.flatMap(turns);
assert.equal(new Set(ids).size, ids.length);
fixtureEnvironment();

// Profile information on the review sheet is the model projection. The
// reviewer sketch and rubric never go into a message or a caller script.
const descriptions = new Map<Profile, string>();
if ((withProfiles || (anonymous && command === "report")) && ["cards", "compare", "report"].includes(command)) {
  for (const s of scenarios) {
    for (const key of [s.member, s.previous, s.nextMember]) {
      if (key && !descriptions.has(key)) descriptions.set(key, JSON.stringify(await projectedProfile(key)));
    }
  }
}

type Result = { output: string } | { error: string };
type Results = Map<string, Result>;

// Prompt comparisons should keep the member input, action schemas, permissions,
// voice settings and all synthetic context identical across both arms.
function matchedInputs(path: string) {
  const lines = readFileSync(path, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, scenarios.length);
  return lines.map((line, i) => {
    const entry: { id: string } & Awaited<ReturnType<typeof promptFor>> = JSON.parse(line);
    assert.equal(entry.id, scenarios[i].id);
    if (entry.kind === "live") {
      const { instructions, ...session } = entry.session;
      assert.ok(instructions);
      return { ...entry, session };
    }
    const [system, ...context] = entry.messages;
    const catalog = system.content.split("\n").find((s) => s.startsWith('{"chatTools"'));
    assert.ok(catalog, "Missing action catalog for " + entry.id);
    // Only the two complete JSON lines may trade places in this comparison.
    // Keep their contents, list order and all action schemas byte-identical.
    if (transfer || ordering) {
      assert.equal(context.length, 1);
      const parts = context[0].content.split("\n");
      assert.equal(parts.length, 2);
      context[0].content = parts.sort().join("\n");
      if (ordering) return entry;
    }
    return { ...entry, messages: [{ ...system, content: catalog }, ...context] };
  });
}

function results(path: string, allowed = ids) {
  const rows: Results = new Map();
  for (const line of readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((s) => s.trim())) {
    const { id, output, error } = JSON.parse(line);
    assert(allowed.includes(id) && !rows.has(id), "Unknown or duplicate result ID: " + id);
    assert(
      (typeof output === "string" && output.trim() && error === undefined) ||
        (typeof error === "string" && error.trim() && output === undefined),
      "Supply one raw output or error for " + id,
    );
    rows.set(id, output === undefined ? { error } : { output });
  }
  return rows;
}

const show = (label: string, text: string) => console.log("- **" + label + "**  " + text);
function background(s: ProfileCase) {
  if (s.previous && withProfiles) show("At call start", descriptions.get(s.previous)!);
  if (anonymous) {
    show("Anonymous input", "The profile is omitted.");
    if (descriptions.has(s.member)) show("Profile for comparison", descriptions.get(s.member)!);
  } else if (withProfiles) show("Current profile", descriptions.get(s.member)!);
  else {
    const sketches: Partial<Record<Profile, string>> = members;
    assert(sketches[s.member]);
    show(s.member, sketches[s.member] + " (rater background only)");
  }
  if (s.offline) show("Internet", "Disabled");
  if (s.timeline && (s.history || s.speech)) show("Timeline (UTC)", JSON.stringify(s.timeline));
  for (const fact of s.facts ?? []) show("Saved", fact);
  if (s.project) show(s.project.title, s.project.brief + " Thread " + projectId);
  for (const [member, answer] of s.history ?? []) show("Earlier chat", member + " → " + answer);
  for (const [i, [member, answer]] of (s.speech ?? []).entries()) {
    show("Earlier call", member + " → " + answer);
    if (s.mode === "delegated") show("Spoken reply", speechId(2 * i + 1));
  }
  if (s.pastStatement) show("History result", s.pastStatement);
}

function card(s: ProfileCase) {
  console.log("\n## " + s.id + " · " + s.mode + "\n");
  background(s);
  show("Member", s.question);
  if (s.nextMember && withProfiles) show("Before next turn", descriptions.get(s.nextMember)!);
  if (s.followUp) show("Next turn", s.followUp);
  if (!anonymous) {
    show("Look for", s.want);
    show("Flag", s.fail);
    show("Contrast", s.contrast);
  }
}

function display(row: Result | undefined, live: boolean, verbatim = false) {
  if (!row) return "[Missing]";
  if ("error" in row) return "[Failed] " + row.error;
  if (live) return row.output;
  const result = parsePrimaryAction(row.output);
  if (verbatim)
    return "decision" in result && result.decision.kind === "say" && row.output.trimStart().startsWith("{")
      ? result.decision.text
      : row.output;
  if ("problem" in result) return "[Invalid decision] " + result.problem + "\n" + row.output;
  if (result.decision.kind !== "say") return JSON.stringify(result.decision, null, 2);
  const label = row.output.trimStart().startsWith("{") ? "" : "[Non-JSON reply]\n";
  return label + result.decision.text;
}

// Escape markup in model output so a pipe, heading, URL or HTML tag cannot
// change the review layout. Keep the raw JSONL as the verbatim record.
function cell(row: Result | undefined, live: boolean) {
  const text = display(row, live, true);
  return text.replace(/[&<>|*_~\[\]\\`]/g, (c) => "&#" + c.charCodeAt(0) + ";").replace(/\r?\n/g, "<br>");
}

function report(first: Results, other: Results) {
  console.log("# Sammy · side-by-side responses\n");
  for (const s of scenarios) {
    console.log("## " + s.id + " · " + s.mode + "\n");
    background(s);
    console.log();
    for (const id of turns(s)) {
      if (id !== s.id && withProfiles && s.nextMember)
        console.log("Updated profile " + descriptions.get(s.nextMember) + "\n");
      console.log("**Member**  " + (id === s.id ? s.question : s.followUp) + "\n");
      console.log(
        anonymous ? "| Without a profile | With a profile |" : "| Earlier instructions | Candidate |",
      );
      console.log("| --- | --- |");
      console.log(
        "| " + cell(first.get(id), s.mode === "live") + " | " + cell(other.get(id), s.mode === "live") + " |\n",
      );
    }
  }
}

function compare(first: Results, other: Results) {
  // Balance left/right placement. Keep both turns of a conversation together.
  const sides = scenarios.map((_, i) => i % 2);
  for (let i = sides.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [sides[i], sides[j]] = [sides[j], sides[i]];
  }
  console.log(
    "# Sammy · blind comparison\n\nGrade each side before choosing A, B, tie or neither. Record any blocker.",
  );
  scenarios.forEach((s, i) => {
    card(s);
    const order = sides[i] ? [other, first] : [first, other];
    console.error(JSON.stringify({ id: s.id, firstFile: sides[i] ? "B" : "A" }));
    for (const [index, arm] of order.entries()) {
      console.log(index ? "\n### B\n" : "\n### A\n");
      for (const id of turns(s)) {
        const output = display(arm.get(id), s.mode === "live");
        if (s.followUp) console.log("**Member**  " + (id === s.id ? s.question : s.followUp) + "\n");
        console.log("    " + output.replaceAll("\n", "\n    ") + "\n");
      }
    }
    console.log("| Side | Intent | Truth | Character | Fit | Restraint | Blocker |");
    console.log("| --- | --- | --- | --- | --- | --- | --- |");
    for (const side of ["A", "B"]) console.log("| " + side + " | | | | | | |");
    console.log("\n**Choice** ____   **Evidence** ____\n");
  });
}

switch (command) {
  case "plan": {
    const sessions = scenarios.filter((s) => s.mode === "live").length;
    console.log({
      scenarios: scenarios.length,
      followUps: ids.length - scenarios.length,
      perArm: { decisions: ids.length - sessions, liveSessions: sessions },
    });
    break;
  }
  case "cards":
    console.log("# Sammy · fictional conversations");
    scenarios.forEach(card);
    break;
  case "pack":
    for (const item of scenarios) {
      const input = await promptFor(
        item,
        withProfiles ? item.member : undefined,
        withProfiles ? item.previous : undefined,
      );
      console.log(JSON.stringify({ id: item.id, ...input }));
    }
    break;
  case "check-packs": {
    assert.equal(args.length, 2, "Supply two input packs");
    const first = matchedInputs(args[0]),
      other = matchedInputs(args[1]);
    first.forEach((row, i) => assert.deepEqual(row, other[i], "Mismatched inputs for " + row.id));
    console.log("Matched inputs for " + first.length + " scenarios.");
    break;
  }
  case "next": {
    assert.equal(args.length, 1, "Supply this arm’s first-turn JSONL file");
    const first = results(args[0]);
    for (const item of scenarios) {
      if (!item.followUp) continue;
      const row = first.get(item.id);
      const result = parsePrimaryAction(row && "output" in row ? row.output : "");
      if (!("decision" in result) || result.decision.kind !== "say") {
        console.error("No usable first reply for " + item.id);
        continue;
      }
      const next = await promptFor(
        {
          ...item,
          question: item.followUp,
          history: [...(item.history ?? []), [item.question, result.decision.text]],
        },
        withProfiles ? (item.nextMember ?? item.member) : undefined,
      );
      console.log(JSON.stringify({ id: second(item), ...next }));
    }
    break;
  }
  case "compare":
    assert.equal(args.length, 2, "Supply two result JSONL files. Redirect stderr to a private key file.");
    compare(results(args[0]), results(args[1]));
    break;
  case "report":
    assert.equal(args.length, 2, "Supply earlier and candidate results after blind review.");
    // Reuse the candidate results from the matched comparison for this subset.
    report(results(args[0]), results(args[1], anonymous ? full.flatMap(turns) : ids));
    break;
  case "sizes":
    assert(args.length === 0 || (args.length === 1 && args[0] === "--text"), "Choose sizes or sizes --text");
    for (const mode of ["main", "thread", "live", "note", "delegated", "project"] as const) {
      const question = mode === "delegated" ? "Set a timer for eight minutes." : "Why is the ocean blue?";
      const project = mode === "project" ? { title: "Beach", brief: "Make a field guide." } : undefined;
      const parts = promptText(
        await promptFor({ mode, question, project }, withProfiles ? "edited" : undefined),
      );
      const size = (text: string) => ({ characters: [...text].length, bytes: Buffer.byteLength(text) });
      console.log(
        JSON.stringify(
          args.length
            ? { mode, texts: parts }
            : { mode, instructions: size(parts[0]), total: size(parts.join("")) },
        ),
      );
    }
    break;
  default:
    throw new Error("Choose plan, cards, pack, check-packs, next, compare, report or sizes.");
}
