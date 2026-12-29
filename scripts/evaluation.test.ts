import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { modelJobs } from "../lib/household-models";
import { checkLiveEnvironment, evaluationOptions, harnessOnly, inferenceBudget } from "./evaluation";

const root = fileURLToPath(new URL("..", import.meta.url));
const commands = ["eval-memory", "eval-memory-recall", "eval-family-publication", "check-game-studio"] as const;
type Command = (typeof commands)[number];
const testEnv = { NODE_ENV: "test" } as const;

// Run only offline command paths, without inheriting local credentials or Node preloads.
// The normal fetch guard plus a socket tripwire also forbid a PostgreSQL connection.
function cli(command: Command, args: string[], env: Record<string, string> = {}) {
  assert(!args.includes("--live"));
  const noSockets = "import { Socket } from 'node:net'; Socket.prototype.connect = () => process.exit(90);";
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/fixtures/reject-unmocked-fetch.cjs",
      "--import",
      "tsx",
      // tsx probes its own local IPC pipe during startup. Block sockets before the command loads.
      "--import",
      "data:text/javascript," + encodeURIComponent(noSockets),
      "scripts/" + command + ".ts",
      ...args,
    ],
    { cwd: root, env: { PATH: process.env.PATH, ...testEnv, ...env }, encoding: "utf8", timeout: 15000 },
  );
  if (result.error) throw result.error;
  return result;
}

function plan(command: Command, ...args: string[]) {
  const result = cli(command, args);
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.mode, "plan");
  assert.equal(value.provider, "digitalocean");
  return value;
}

test("default, plan and help are offline even with unusable shell database settings", () => {
  for (const command of commands) {
    const initial = plan(command);
    const result = cli(command, ["--plan"], { CI: "1", DATABASE_URL: "invalid", DATABASE_CA: "invalid" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), initial);
    const help = cli(command, ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--plan/);
    assert.match(help.stdout, /--live can incur DigitalOcean charges/);
  }
});

test("learning accounts for removals, alternative suites and exact case names", () => {
  const ordinary = plan("eval-memory");
  assert.equal(ordinary.model, modelJobs.memory.initial);
  assert.equal(ordinary.reviewer, modelJobs.memoryReview.initial);
  assert.deepEqual([ordinary.cases, ordinary.extractions, ordinary.maximumRequests], [17, 15, 32]);
  const continuity = plan("eval-memory", "--continuity");
  assert.deepEqual([continuity.cases, continuity.extractions, continuity.maximumRequests], [16, 15, 31]);
  const subset = plan("eval-memory", "--plan", "--only=direct save,remove");
  assert.deepEqual(subset.names, ["direct save", "remove"]);
  assert.equal(subset.maximumRequests, 3);
  assert.equal(plan("eval-memory", "--continuity", "--only=specific-removal").maximumRequests, 1);
  const typo = cli("eval-memory", ["--only=remove,missing"]);
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /Unknown case/);
});

test("recall budgets one correction per decision and up to three history decisions", () => {
  const full = plan("eval-memory-recall");
  assert.deepEqual(
    [full.cases, full.maximumDecisions, full.maximumCorrections, full.maximumRequests],
    [4, 6, 6, 12],
  );
  const history = plan("eval-memory-recall", "--history-only", "--second-model");
  assert.equal(history.model, "kimi-k3.1-pro");
  assert.deepEqual(history.names, ["history"]);
  assert.equal(history.maximumRequests, 6);
});

test("publication includes warmups, local declines and conditional second reviews", () => {
  for (const [args, cases, trials, maximum] of [
    [[], 18, 19, 16],
    [["--stream"], 29, 30, 54],
    [["--context"], 83, 84, 162],
    [["--context", "--repeat=5"], 83, 172, 338],
  ] as const) {
    const result = plan("eval-family-publication", ...args);
    assert.equal(result.cases, cases);
    assert.equal(result.trials, trials);
    assert.equal(result.warmups, 1);
    assert.equal(result.scored, trials - 1);
    assert.equal(result.local, 3);
    assert.equal(result.maximumRequests, maximum);
  }
  const subset = plan(
    "eval-family-publication",
    "--context",
    "--repeat=3",
    "--only=quote-cut,displacement",
    "--reviewer=openai-gpt-6.2-sol",
  );
  assert.equal(subset.model, "openai-gpt-6.2-sol");
  assert.deepEqual([subset.warmups, subset.trials, subset.maximumRequests], [0, 4, 8]);
  assert.equal(plan("eval-family-publication", "--only=direct-profanity").maximumRequests, 0);
});

test("game rehearsal budgets computers independently of inference", () => {
  const game = plan("check-game-studio");
  assert.equal(game.service, "harness-runtime");
  assert.equal(game.maximumComputers, 2);
  assert.equal(game.maximumInferenceRequests, 0);
  assert.equal(game.agent, "none");
  assert.equal(game.egress, "closed");
});

test("parse live options without entering any command's live path", () => {
  for (const command of commands) {
    for (const args of [
      ["--live", "--plan"],
      ["--help", "--live"],
      ["--live", "--live"],
      ["--plan", "--plan"],
      ["--live=true"],
      ["--live", "--force"],
      ["--live", "--"],
      ["--live", "input.json"],
    ])
      assert.throws(() => evaluationOptions(command, args));
  }
  assert(evaluationOptions("eval-memory", ["--live", "--continuity", "--only=book"]).flags.has("--continuity"));
  assert(
    evaluationOptions("eval-memory-recall", ["--live", "--history-only", "--second-model"]).flags.has(
      "--second-model",
    ),
  );
  assert.throws(() => evaluationOptions("check-game-studio", ["--repeat=1"]));
  for (const args of [
    ["--stream", "--context"],
    ["--repeat=1", "--repeat=2"],
    ["--repeat"],
    ["--repeat=0"],
    ["--repeat=6"],
    ["--repeat=1.0"],
    ["--repeat=01"],
    ["--repeat=1=2"],
    ["--only="],
    ["--only=case,"],
    ["--only=case,case"],
    ["--only=case", "--only=other"],
    ["--reviewer=direct:gpt-6.2-sol"],
    ["--reviewer=unknown"],
  ])
    assert.throws(() => evaluationOptions("eval-family-publication", ["--live", ...args]));
});

test("reject CI, shell databases, profiles, unrelated routes and non-verifier configurations", () => {
  const isolated = { ...testEnv, DO_INFERENCE_API_KEY: "fixture" };
  const computer = {
    ...testEnv,
    SAMMY_WORKSPACE_TOKEN: "fixture",
    SAMMY_WORKSPACE_CONFIG_ID: "10000000-0000-4000-8000-000000000001",
  };
  for (const key of [
    "CI",
    "GITHUB_ACTIONS",
    "NODE_TEST_CONTEXT",
    "DATABASE_URL",
    "DATABASE_CA",
    "PGHOST",
    "PGDATABASE",
    "PGSERVICE",
    "PGPASSWORD",
    "OPENAI_API_KEY",
    "SAMMY_EVAL_PROFILE",
  ]) {
    assert.throws(() => checkLiveEnvironment("inference", { ...isolated, [key]: "fixture" }));
    assert.throws(() => checkLiveEnvironment("harness-runtime", { ...computer, [key]: "fixture" }));
  }
  assert.throws(() => checkLiveEnvironment("inference", { ...isolated, ...computer }));
  assert.throws(() => checkLiveEnvironment("harness-runtime", { ...isolated, ...computer }));
  assert.throws(() => checkLiveEnvironment("inference", testEnv));
  assert.throws(() => checkLiveEnvironment("inference", { ...testEnv, DO_INFERENCE_API_KEY: " " }));
  assert.throws(() => checkLiveEnvironment("harness-runtime", testEnv));
  assert.throws(() => checkLiveEnvironment("harness-runtime", { ...computer, SAMMY_WORKSPACE_AUTH: "oauth" }));
  assert.throws(() =>
    checkLiveEnvironment("harness-runtime", { ...computer, SAMMY_WORKSPACE_CONFIG_ID: "invalid" }),
  );
  assert.throws(() =>
    checkLiveEnvironment("harness-runtime", {
      ...computer,
      SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { helper: computer.SAMMY_WORKSPACE_CONFIG_ID } }),
    }),
  );
  checkLiveEnvironment("inference", isolated);
  checkLiveEnvironment("harness-runtime", computer);
});

test("only planned DigitalOcean chat attempts reach the synthetic transport, even after an outage", async () => {
  const model = "openai-gpt-6.2-sol";
  const url = "https://inference.do-ai.run/v1/chat/completions";
  const init = { method: "POST", redirect: "error" as const, body: JSON.stringify({ model }) };
  let sent = 0;
  const simulate = async () => {
    sent++;
    return new Response(null, { status: 503 });
  };
  const description = { service: "inference" as const, model, maximumRequests: 1 };
  assert.throws(() => inferenceBudget({ ...description, model: "direct:gpt-6.2-sol" }, simulate));
  assert.throws(() => inferenceBudget({ ...description, reviewer: "direct:gpt-6.2-sol" }, simulate));
  assert.throws(() => inferenceBudget({ ...description, maximumRequests: NaN }, simulate));
  const budget = inferenceBudget(description, simulate);
  await assert.rejects(budget.dispatch(url, { ...init, body: "invalid" }));
  await assert.rejects(budget.dispatch("https://api.openai.com/v1/chat/completions", init));
  await assert.rejects(budget.dispatch(url, { ...init, redirect: "follow" }));
  await assert.rejects(budget.dispatch(url, { ...init, body: JSON.stringify({ model: "unexpected" }) }));
  assert.equal(sent, 0);
  assert.equal((await budget.dispatch(url, init)).status, 503);
  await assert.rejects(budget.dispatch(url, init));
  assert.equal(sent, 1);
  assert.deepEqual(budget.report(), { requests: 1, blocked: true });
});

test("the no-agent computer check can clean up sessions and cannot call inference", async () => {
  const base = "https://api.digitalocean.com/v2/harness-runtime/";
  const init = { redirect: "error" as const };
  let sent = 0;
  const dispatch = harnessOnly(async () => {
    sent++;
    return new Response(null, { status: 204 });
  });
  await assert.rejects(dispatch("https://inference.do-ai.run/v1/chat/completions", init));
  await assert.rejects(dispatch(base + "../droplets", init));
  await assert.rejects(dispatch(base + "sessions", { redirect: "follow" }));
  assert.equal(sent, 0);
  await dispatch(base + "configs/fixture", init);
  await dispatch(base + "sessions/fixture", { ...init, method: "DELETE" });
  assert.equal(sent, 2);
});
