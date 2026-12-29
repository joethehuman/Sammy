// Passive checks for the starter DigitalOcean installation. Read files or
// redirected JSON only. Never start a process, send a request or print input.
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

class CheckFailure extends Error {}
function requireValue(ok, message) {
  if (!ok) throw new CheckFailure(message);
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function checkDraft(source) {
  // Only the uncredentialed initial draft is supported. Avoid echoing raw
  // parser errors, YAML lines or component values if given a populated file.
  const spec = parse(source, { maxAliasCount: 0, logLevel: "silent" });
  const web = spec.services?.[0],
    job = spec.jobs?.[0],
    worker = spec.workers?.[0];
  requireValue(spec.name && spec.region && uuid.test(spec.vpc?.id), "Check the app name, region and VPC ID.");
  requireValue(
    spec.services?.length === 1 &&
      web?.name === "web" &&
      spec.jobs?.length === 1 &&
      job?.name === "migrate" &&
      job.kind === "PRE_DEPLOY" &&
      (!spec.workers || (spec.workers.length === 1 && worker?.name === "worker")),
    "Use one web service, the pre-deploy migration job and at most one worker.",
  );
  requireValue(!spec.envs?.length, "Set the starter variables on components only.");
  requireValue(
    spec.ingress?.rules?.length === 1 &&
      spec.ingress.rules[0]?.component?.name === "web" &&
      web.http_port === 8080 &&
      web.health_check?.http_path === "/api/ready",
    "Route ingress to web on port 8080 with the readiness check.",
  );
  const github = web.github;
  requireValue(
    github?.repo !== "OWNER/REPOSITORY" && /^[\w.-]+\/[\w.-]+$/.test(github?.repo) && github?.branch,
    "Choose the reviewed GitHub source and branch.",
  );
  const entries = new Map();
  for (const [component, entry] of [
    [web, "server/start.ts"],
    [job, "scripts/migrate.ts"],
    [worker, "server/worker.ts"],
  ]) {
    if (!component) continue;
    requireValue(
      component.github?.repo === github.repo &&
        component.github.branch === github.branch &&
        component.github.deploy_on_push === false,
      "Use one source and disable deploy-on-push for every component.",
    );
    requireValue(component.run_command?.endsWith(" " + entry), "Check the starter run commands.");
    const fields = new Map();
    for (const item of component.envs ?? []) {
      requireValue(
        item?.key && !fields.has(item.key) && item.scope === "RUN_TIME",
        "Use unique runtime-only variables in each component.",
      );
      requireValue(
        !["OWNER_EMAIL", "OWNER_PASSWORD"].includes(item.key),
        "Supply owner account details only to local setup or recovery.",
      );
      if (item.type === "SECRET") requireValue(!item.value, "Check a draft with empty secret fields.");
      fields.set(item.key, item);
    }
    entries.set(component, fields);
    for (const key of ["DATABASE_URL", "DATABASE_CA", "BETTER_AUTH_SECRET"]) {
      requireValue(
        fields.get(key)?.type === "SECRET",
        "Use secret fields for database and authentication values.",
      );
    }
    const url = fields.get("BETTER_AUTH_URL")?.value;
    requireValue(
      (url === "${APP_URL}" || (/^https:\/\/[^/]+$/.test(url) && new URL(url).origin === url)) &&
        url === entries.get(web).get("BETTER_AUTH_URL")?.value,
      "Use the same HTTPS origin on every component.",
    );
    requireValue(
      component === job
        ? fields.get("RUNTIME_DB_ROLE")?.value && !fields.has("DO_INFERENCE_API_KEY")
        : !fields.has("RUNTIME_DB_ROLE") &&
            (!fields.has("DO_INFERENCE_API_KEY") || fields.get("DO_INFERENCE_API_KEY")?.type === "SECRET"),
      "Keep the grant target on the job and optional inference secrets on runtime components.",
    );
  }
  const settings = entries.get(web);
  requireValue(
    settings.get("SAMMY_BIND_HOST")?.value === "0.0.0.0" && settings.get("SAMMY_DO_INGRESS")?.value === "1",
    "Check the web listener and ingress settings.",
  );
  requireValue(
    settings.get("SAMMY_WEB_WORKERS")?.value === (worker ? "off" : "on"),
    "Use web queues only when there is no separate worker.",
  );
  return worker ? "Starter draft includes a separate worker." : "Starter draft runs queues in web.";
}

function singleResult(input) {
  const value = JSON.parse(input);
  if (!Array.isArray(value)) return value;
  requireValue(value.length === 1, "Expected one result from doctl.");
  return value[0];
}

export function egress(input, vpc) {
  const app = singleResult(input);
  requireValue(uuid.test(vpc) && app.vpc?.id === vpc, "The app does not match the expected VPC.");
  const addresses = app.vpc?.egress_ips?.map((entry) => entry.ip);
  requireValue(
    addresses?.length && addresses.every((address) => typeof address === "string" && isIP(address)),
    "Private VPC egress addresses are missing or incomplete. Wait for provisioning and check again.",
  );
  return addresses.join("\n");
}

export function checkDeployment(input, sha, separateWorker) {
  const release = singleResult(input);
  requireValue(/^[a-f0-9]{40}$/.test(sha), "Provide the full reviewed Git commit.");
  requireValue(release.phase === "ACTIVE", "The selected deployment is not active.");
  const matches = (list, name) =>
    list?.length === 1 && list[0].name === name && list[0].source_commit_hash === sha;
  requireValue(
    matches(release.services, "web") &&
      matches(release.jobs, "migrate") &&
      (separateWorker ? matches(release.workers, "worker") : !release.workers?.length),
    "Check every component, including migrate, against the reviewed commit and expected worker layout.",
  );
  requireValue(!release.progress?.error_steps, "Inspect failed deployment steps.");
  return "Active component revisions match. Confirm the pre-deploy migration log and /api/ready separately.";
}

function main([mode, value, extra, ...rest]) {
  if (value && extra === undefined && mode === "draft") return checkDraft(readFileSync(value, "utf8"));
  if (value && extra === undefined && mode === "egress") return egress(readFileSync(0, "utf8"), value);
  if (value && mode === "deployment" && !rest.length && (extra === undefined || extra === "--worker"))
    return checkDeployment(readFileSync(0, "utf8"), value, extra === "--worker");
  throw new CheckFailure(
    "Use draft FILE, egress VPC_ID or deployment COMMIT [--worker]. See docs/start/digitalocean.md.",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (error) {
    console.error(
      error instanceof CheckFailure
        ? error.message
        : "Cannot read the starter YAML or doctl JSON. Check the file, syntax and input format.",
    );
    process.exitCode = 1;
  }
}
