// Default mode is entirely passive. --database runs a restricted readiness
// probe and reads two enrollment flags. Neither path invokes a provider.
import {
  serviceStartup,
  bundlesInstalled,
  enrollmentColumns,
  installation,
  type Enrollment,
  type ServiceCheck,
} from "../lib/installation";
import { modelJobs, modelNames, type ModelRole } from "../lib/household-models";
import { modelOptionAvailable } from "../lib/managed-config";

function report(name: string, check: ServiceCheck) {
  console.log(
    `${check.ready ? "  OK" : "  --"}  ${name}${check.ready ? "" : " · needs " + check.needs.join(", ")}`,
  );
}

async function doctor() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--database" && arg !== "--require-default-chat")) {
    console.error("Usage: pnpm run doctor [--database] [--require-default-chat]");
    process.exitCode = 2;
    return;
  }
  const requireDefaultChat = args.includes("--require-default-chat");
  console.log("Sammy · local configuration");
  console.log("This checks configuration only. No model, storage or billing requests are sent.");
  console.log(
    "All model and service checks use defaults. Sign in as owner and open Household → Models & tools for saved routes.",
  );
  console.log(
    requireDefaultChat
      ? "Exit status includes the default Sammy and family review credentials."
      : "Provider credentials are optional for this check. Add --require-default-chat to require the default chat credentials.",
  );
  const env = process.env;
  const basic = serviceStartup(env);
  report("Web settings", basic);
  const node = /^22\.(?:1[3-9]|[2-9][0-9])\./.test(process.versions.node);
  report("Node.js", { ready: node, needs: ["Node 22.13 or later within 22.x"] });
  let ready = basic.ready && node;
  let enrollment: Enrollment = {};
  for (const warning of basic.warnings) console.warn("  --  " + warning);

  if (args.includes("--database") && ready) {
    const { createReadiness } = await import("../server/readiness");
    const check = createReadiness();
    const { db } = await import("../lib/db");
    try {
      const valid = await check.check();
      ready &&= valid;
      report("Restricted database and schema", {
        ready: valid,
        needs: ["an initialized schema, separate runtime login and current grants"],
      });
      if (valid) enrollment = (await db.query<Enrollment>(`SELECT ${enrollmentColumns}`)).rows[0];
    } finally {
      await Promise.all([db.end(), check.close()]);
    }
  } else {
    console.log(
      "  ·   Database and OAuth enrollment unverified. Run pnpm run doctor --database with the restricted login.",
    );
  }

  console.log("\nDefault routes · local provider keys or project mappings");
  const services = installation({}, enrollment);
  for (const role of Object.keys(modelJobs) as ModelRole[]) {
    const model = modelJobs[role].initial;
    const available = modelOptionAvailable(role, model);
    console.log(
      `  ${available ? "OK" : "--"}  ${modelJobs[role].label} · ${modelNames[model]}${available ? "" : " · setup required"}`,
    );
  }
  console.log("\nServices with default models · check household permissions and team eligibility separately");
  for (const [service, status] of Object.entries(services)) report(service, status);
  if (env.SAMMY_WEB_WORKERS === "off")
    console.log("  ·   Separate workers required. Check their configuration and project bundles there.");
  if (env.SAMMY_MANAGED_MODEL_CONFIGS && !bundlesInstalled())
    console.log(
      "  ·   Missing project bundles here. Build both architectures and the game tools on project workers.",
    );
  if (!services.chat.ready) {
    console.log("\nDefault chat and review need " + services.chat.needs.join(", ") + ".");
    console.log("For a fictional household without provider access, use pnpm demo.");
  }
  if (!ready || (requireDefaultChat && !services.chat.ready)) process.exitCode = 1;
}

doctor().catch(() => {
  console.error(
    "Couldn’t check settings. Verify environment formats, the runtime login and migrations. No values were printed.",
  );
  process.exitCode = 1;
});
