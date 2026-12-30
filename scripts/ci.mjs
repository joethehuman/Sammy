// Select work from changed paths. Never interpret a filename as a command
// or run live evaluations, connect to a service, deploy or flash hardware.
import { fixtureFile, groups, suites } from "./test-index.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const rules = [
  // Paths may match more than one subject. Keep the checks additive.
  [
    /^(?:Dockerfile\.demo|compose\.demo|scripts\/(?:demo\/|configure-local|setup|doctor|recover-owner|hosting)|lib\/(?:auth|installation|configuration|same-origin|web-origin|background-workers)|server\/(?:validate-settings|readiness|start|worker))/,
    "setup",
    "isolation",
  ],
  [/household|profile|quiet-|location|weather|installation|instruction|db\/002_/, "household", "household"],
  [
    /^agent\/|character\/|instruction|primary-action|primary-context|family-skill|work-intent|capabilities|tool-choice/,
    "prompts",
    "household",
  ],
  [
    /conversation|composer|browser-turn|chat-|managed-primary|family-model-turn|message|viewport|turn-preview|history|streamed-replies/,
    "chat",
    "chat",
  ],
  [/review|publication|family-policy|withdrawn|spoken-draft/, "review", "reviews"],
  [
    /billing|usage-|models?|managed-(?:provider|config)|family-inference|direct-primary|provider-|inference-/,
    "models",
    "household",
  ],
  [
    /memory|memories|(?:profile[-_]identity)|conversation-recall|note-reference|browser[-_]privacy/,
    "memory",
    "memory privacy",
  ],
  [/family-(?:tools|broker|context)|google|weather|location|tool-access|trusted-explore/, "tools", "household"],
  [/google/, "tools", "google"],
  [/sender|gateway[-_]grant/, "setup", "enrollment"],
  [/asset|artwork|media|saved-|version-|(?:^|[-/])file-|photo-|pdf-|examples\/rotate/, "files", "files"],
  [/saved-|version-|game-save/, "files", "saved"],
  [
    /project|workspace|managed-(?:harness|project)|worker-loop|lease|retry-|family-broker/,
    "projects",
    "projects",
  ],
  [/retry-|project-threads/, "projects", "retry"],
  [/game|twenty-questions|binjgb/, "games", ""],
  [
    /device-call|device-conversation|live-|call-|voice-|handheld\/|sammy-device|family-skills|intent\//,
    "calls",
    "calls",
  ],
  [/voice|speech|dictat|device-note|transcript|adpcm/, "audio", "voice"],
  [/device|pairing|handheld\/|sammy-motion/, "device", "device-context"],
  [/^(?:db\/|infra\/.*\.sql|scripts\/(?:database\/|migrat)|lib\/db)/, "setup", "isolation"],
  [/scripts\/(?:eval|check-game-studio|test-household-models)|family-review-cases/, "evaluations", ""],
  [/scripts\/(?:ci|check-offline|test-index)|\.github\/workflows\/|^infra\/.*\.yaml$/, "setup", ""],
];

export function selectChecks(files) {
  const source = files.filter(
    (file) => !/\.(?:md|txt|csv)$/i.test(file) || file.endsWith("AUTHORING.md") || file.startsWith("agent/"),
  );
  const matches = (pattern) => source.some((file) => pattern.test(file));
  const offline = new Set(),
    database = new Set();
  // A transitive parser update can change previews and project imports without touching either caller.
  if (matches(/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/)) {
    for (const subject of ["chat", "files", "projects"]) offline.add(subject);
  }
  const changed = new Set(source);
  for (const [subject, tests] of groups) if (tests.some((file) => changed.has(file))) offline.add(subject);
  for (const [flag, fixtures] of suites)
    if (fixtures.some((name) => changed.has("scripts/" + fixtureFile(name)))) database.add(flag);
  for (const [pattern, subject, flags] of rules) {
    if (!matches(pattern)) continue;
    offline.add(subject);
    for (const flag of flags.split(" ").filter(Boolean)) database.add("--" + flag);
  }
  for (const name of offline) if (!groups.has(name)) throw new Error("Unknown offline group: " + name);
  for (const flag of database) if (!suites.has(flag)) throw new Error("Unknown database flag: " + flag);
  const build = matches(
    /^(?:app\/|components\/|lib\/|server\/|public\/|agent\/|package\.json|pnpm-|tsconfig\.json|next\.config|postcss\.config)/,
  );
  if (build && !offline.size) offline.add("chat");
  return {
    offline: [...offline],
    database: [...database],
    decisions: matches(/^(?:lib\/handheld\/|scripts\/intent\/|server\/(?:device-call|call-|sammy-device))/),
    checkpoint: matches(/^workspace\/(?:checkpoint|test_checkpoint)\.py$/),
    games: matches(
      /^(?:workspace\/game-studio\/|public\/game-boy\/|scripts\/(?:game-|check-game-inputs|build-game))/,
    ),
    firmware: files.some((file) =>
      /^firmware\/(?:audio\/|main\/|tests\/|tools\/|sammy_origin|provision-voice|CMakeLists)/.test(file),
    ),
    demo: matches(
      /^(?:scripts\/demo\/|Dockerfile\.demo|compose\.demo|scripts\/setup|lib\/auth\.|server\/start\.)/,
    ),
    build,
  };
}

function run(command, args, cwd = ".") {
  console.log("+", command, ...args);
  execFileSync(command, args, { stdio: "inherit", cwd });
}
function cli([mode, ...args]) {
  if (mode === "--plan" && args.length) {
    console.log(JSON.stringify(selectChecks(args), null, 2));
    return;
  }
  if (mode !== "--run" || args.length !== 1 || !/^[a-f0-9]{40}$/.test(args[0]))
    throw new Error("Use --plan followed by changed paths, or --run followed by a full base commit ID.");
  const paths = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", args[0], "HEAD", "--"], {
    encoding: "utf8",
  });
  const checks = selectChecks(paths.split("\0").filter(Boolean));
  console.log(checks);
  if (checks.offline.length) run("pnpm", ["run", "check:offline", ...checks.offline]);
  if (checks.database.length) run("pnpm", ["run", "check:database", ...checks.database]);
  if (checks.decisions) run("pnpm", ["run", "eval:decisions"]);
  if (checks.checkpoint) run("python3", ["-B", "-m", "unittest", "test_checkpoint"], "workspace");
  if (checks.games) run("python3", ["scripts/check-game-inputs.py"]);
  if (checks.firmware) {
    for (const pattern of ["test_origin.py", "test_prompts.py"]) {
      run("python3", ["-B", "-m", "unittest", "discover", "-s", "tests", "-p", pattern], "firmware");
    }
  }
  if (checks.demo) run("pnpm", ["run", "demo:check"]);
  if (checks.build) run("pnpm", ["build"]);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli(process.argv.slice(2));
