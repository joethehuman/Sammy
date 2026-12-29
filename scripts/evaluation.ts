// Standalone maintainer commands. Parse and plan using only checked-in data.
// Load the application and its provider clients inside the live callbacks.
import { inferenceRoute, modelJobs } from "../lib/household-models";
import { verifierConfig } from "../lib/managed-config";

const switches = {
  "eval-memory": ["--continuity", "--only=NAME,NAME"],
  "eval-memory-recall": ["--history-only", "--second-model"],
  "eval-family-publication": ["--stream", "--context", "--repeat=1..5", "--only=NAME,NAME", "--reviewer=MODEL"],
  "check-game-studio": [],
};
type Command = keyof typeof switches;
type InferencePlan = { service: "inference"; model: string; reviewer?: string; maximumRequests: number };
type Plan = InferencePlan | { service: "harness-runtime"; maximumComputers: number };
class UsageError extends Error {}

const reviewers = modelJobs.review.options.filter((model) => inferenceRoute(model).provider === "digitalocean");

export function evaluationOptions(command: Command, args: string[]) {
  const flags = new Set<string>();
  let only: string[] | undefined;
  let repeats = 1;
  let reviewer = modelJobs.review.initial;
  const allowed = ["--help", "--plan", "--live", ...switches[command]];
  for (const arg of args) {
    const [flag, value, extra] = arg.split("=");
    const option = allowed.find((s) => s.split("=")[0] === flag);
    if (!option || extra !== undefined || option.includes("=") !== (value !== undefined) || flags.has(flag))
      throw new UsageError("Unknown, malformed or repeated option.");
    flags.add(flag);
    if (flag === "--only") {
      only = value.split(",");
      if (only.some((name) => !name.trim()) || new Set(only).size !== only.length)
        throw new UsageError("Use a comma-separated list of distinct case names from the plan.");
    }
    if (flag === "--repeat") {
      if (!/^[1-5]$/.test(value)) throw new UsageError("Use --repeat=1 through --repeat=5.");
      repeats = Number(value);
    }
    if (flag === "--reviewer") {
      if (!reviewers.includes(value)) throw new UsageError("Choose a DigitalOcean reviewer from --help.");
      reviewer = value;
    }
  }
  if ((flags.has("--help") && flags.size !== 1) || (flags.has("--plan") && flags.has("--live")))
    throw new UsageError("Choose one mode. Use --help on its own.");
  if (flags.has("--stream") && flags.has("--context"))
    throw new UsageError("Choose --stream or --context. Context already uses streaming review.");
  return { flags, only, repeats, reviewer };
}

export function selectCases<T>(items: T[], name: (item: T) => string, only?: string[]) {
  if (!only) return items;
  const names = new Set(items.map(name));
  if (only.some((id) => !names.has(id)))
    throw new UsageError("Unknown case. Run --plan for the selected suite to list case names.");
  return items.filter((item) => only.includes(name(item)));
}

export function checkLiveEnvironment(service: Plan["service"], env: NodeJS.ProcessEnv) {
  const automation = [
    "CI",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "BUILDKITE",
    "JENKINS_URL",
    "TF_BUILD",
    "NODE_TEST_CONTEXT",
  ];
  if (automation.some((key) => env[key] !== undefined))
    throw new UsageError("Live evaluations are disabled in CI and test runners.");
  if (Object.keys(env).some((key) => /^(DATABASE_|PG[A-Z]|SAMMY_EVAL_PROFILE$)/.test(key)))
    throw new UsageError("Use an isolated shell without a database or profile.");
  if (env.OPENAI_API_KEY !== undefined)
    throw new UsageError("Remove OPENAI_API_KEY from the evaluation shell.");
  if (service === "inference") {
    if (env.SAMMY_WORKSPACE_TOKEN !== undefined || !env.DO_INFERENCE_API_KEY?.trim())
      throw new UsageError("Set a dedicated DO_INFERENCE_API_KEY without a workspace token.");
    return;
  }
  if (
    env.DO_INFERENCE_API_KEY !== undefined ||
    (env.SAMMY_WORKSPACE_AUTH ?? "token") !== "token" ||
    !env.SAMMY_WORKSPACE_TOKEN?.trim()
  )
    throw new UsageError("Use a dedicated SAMMY_WORKSPACE_TOKEN in token mode without an inference key.");
  if (!verifierConfig(env)) throw new UsageError("Set SAMMY_WORKSPACE_CONFIG_ID to a separate verifier UUID.");
}

// Count actual HTTP attempts, including failed requests and secondary checks.
// Fail closed if a production helper changes its route, model or retry behavior.
export function inferenceBudget(plan: InferencePlan, send: typeof fetch) {
  if (!Number.isSafeInteger(plan.maximumRequests) || plan.maximumRequests < 0)
    throw new UsageError("Invalid request budget.");
  const models = new Set([plan.model, plan.reviewer ?? plan.model]);
  for (const model of models) {
    if (inferenceRoute(model).provider !== "digitalocean")
      throw new UsageError("Only DigitalOcean inference is supported.");
  }
  let requests = 0;
  let blocked = false;
  const dispatch: typeof fetch = async (url, init) => {
    let model: unknown;
    try {
      if (typeof init?.body === "string") model = JSON.parse(init.body)?.model;
    } catch {
      // Reject malformed requests along with any other route mismatch.
    }
    if (
      url !== "https://inference.do-ai.run/v1/chat/completions" ||
      init?.method !== "POST" ||
      init.redirect !== "error" ||
      typeof model !== "string" ||
      !models.has(model) ||
      requests >= plan.maximumRequests
    ) {
      blocked = true;
      throw new Error("Request outside the evaluation plan.");
    }
    requests++;
    return send(url, init);
  };
  return { dispatch, report: () => ({ requests, blocked }) };
}

// Leave cleanup available even after a failed build. The check separately caps
// computer allocations and the Harness client validates the no-agent manifest.
export function harnessOnly(send: typeof fetch): typeof fetch {
  return async (url, init) => {
    const endpoint = typeof url === "string" ? new URL(url) : undefined;
    if (
      endpoint?.origin !== "https://api.digitalocean.com" ||
      !/^\/v2\/harness-runtime\/(configs|sessions)(\/|$)/.test(endpoint.pathname) ||
      init?.redirect !== "error"
    )
      throw new Error("Unexpected Harness route.");
    return send(url, init);
  };
}

type Schedule = { plan: Plan; run: () => Promise<void> };
export async function evaluate(
  command: Command,
  prepare: (options: ReturnType<typeof evaluationOptions>) => Schedule,
) {
  const help = [
    "node --import tsx scripts/" + command + ".ts [--plan | --live | --help]",
    ...switches[command].map((flag) => "[" + flag + "]"),
  ].join(" ");
  try {
    const options = evaluationOptions(command, process.argv.slice(2));
    if (options.flags.has("--help")) {
      console.log(help);
      console.log("Defaults to an offline plan. Only --live can incur DigitalOcean charges.");
      if (command === "eval-family-publication") console.log("Reviewers", reviewers.join(", "));
      return;
    }
    const { plan, run } = prepare(options);
    const live = options.flags.has("--live");
    const send = globalThis.fetch;
    const budget = plan.service === "inference" ? inferenceBudget(plan, send) : undefined;
    if (live) checkLiveEnvironment(plan.service, process.env);
    console.log(
      JSON.stringify({
        mode: live ? "live" : "plan",
        provider: "digitalocean",
        liveBilling: budget ? "Inference input and output tokens" : "Harness Runtime computer time",
        ...plan,
      }),
    );
    if (!live) return;
    globalThis.fetch = budget?.dispatch ?? harnessOnly(send);
    try {
      await run();
    } finally {
      globalThis.fetch = send;
      if (budget) {
        const report = budget.report();
        console.log(JSON.stringify(report));
        if (report.blocked) process.exitCode = 1;
      }
    }
  } catch (error) {
    // Provider errors can contain a request, raw output or a configuration value.
    console.error(error instanceof UsageError ? error.message + "\n" + help : "Evaluation failed.");
    process.exitCode = 1;
  }
}
