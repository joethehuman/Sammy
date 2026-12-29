// This catalog is the source for .env.example, the operator reference and
// passive diagnostics. Values here are either public examples or empty.
// Never place a credential, personal address or active deployment ID here.
type Scope = "Runtime" | "All" | "Web" | "Workers" | "Setup" | "Migration";
export type Environment = Readonly<Record<string, string | undefined>>;
type Entry = {
  name: string;
  where: Scope;
  detail: string;
  secret?: boolean;
  local?: string;
  choices?: readonly string[];
};

const item = (
  name: string,
  where: Scope,
  detail: string,
  options: Partial<Pick<Entry, "secret" | "local" | "choices">> = {},
): Entry => ({ name, where, detail, ...options });
const secret = { secret: true };
const flag = { choices: ["0", "1"] };
const visible = { choices: ["true", "false"] };
const grants = { choices: ["oauth", "token"] };

export const configuration: Record<string, Entry[]> = {
  "Runtime and database": [
    item(
      "DATABASE_URL",
      "All",
      "PostgreSQL URL. Use the restricted login for web and workers. Use the schema owner only for setup and migration. Encode password characters.",
      { ...secret, local: "postgresql://sammy_web:ENCODED_RUNTIME_PASSWORD@127.0.0.1:55432/sammy" },
    ),
    item(
      "DATABASE_CA",
      "All",
      "PEM certificate authority for verified database TLS. Omit SSL query parameters when using this.",
      secret,
    ),
    item(
      "BETTER_AUTH_URL",
      "Runtime",
      "Also needed during setup. The site origin without a path. HTTPS is required beyond loopback.",
      { local: "http://127.0.0.1:3000" },
    ),
    item(
      "BETTER_AUTH_SECRET",
      "Runtime",
      "Also needed during setup and enrollment. Generate once with openssl rand -hex 32. Back it up separately. Sessions and encrypted grants depend on it.",
      { ...secret, local: "" },
    ),
    item("SAMMY_BIND_HOST", "Web", "Default 127.0.0.1. Bind to 0.0.0.0 only behind trusted HTTPS ingress.", {
      local: "127.0.0.1",
      choices: ["127.0.0.1", "0.0.0.0"],
    }),
    item("PORT", "Web", "HTTP port behind the proxy or on loopback. Default 3000.", { local: "3000" }),
    item(
      "SAMMY_DO_INGRESS",
      "Web",
      "Default 0. Set to 1 only behind DigitalOcean App Platform ingress which sets the client address.",
      flag,
    ),
    item(
      "SAMMY_WEB_WORKERS",
      "Web",
      "Background queues run in web by default. Set off only with a separate worker. Browser chat still runs on web.",
      { choices: ["off", "on"] },
    ),
    item(
      "WORKER_HEALTH_PORT",
      "Workers",
      "Optional loopback readiness listener for a separate worker. Leave unset to disable it.",
    ),
    item("SAMMY_BUILD_REVISION", "Runtime", "Optional source revision in startup logs."),
    item(
      "SAMMY_RELEASE_REVISION",
      "Runtime",
      "Optional short or full Git revision for project diagnostics. SOURCE_COMMIT is the platform fallback.",
    ),
  ],
  "One-time commands": [
    item(
      "RUNTIME_DB_ROLE",
      "Migration",
      "Restricted login to receive grants, also needed for setup. Remove from the runtime environment.",
    ),
    item(
      "OWNER_EMAIL",
      "Setup",
      "Private owner login address. Supply only to the setup or recovery command.",
      secret,
    ),
    item(
      "OWNER_PASSWORD",
      "Setup",
      "Prefer the hidden interactive prompt. In unattended setup inject a unique 16–128 character secret for this process alone.",
      secret,
    ),
  ],
  "Inference and review": [
    item(
      "DO_INFERENCE_API_KEY",
      "Runtime",
      "DigitalOcean inference key for default chat and family review, memory and other selected jobs. Model use is metered.",
      secret,
    ),
    item(
      "DO_INFERENCE_MODELS",
      "Runtime",
      "Optional comma-separated list of exact model IDs allowed for the app’s DigitalOcean inference key. Omit for all choices. An empty list blocks all. Independent of the project helper and OpenAI Direct.",
    ),
    item(
      "DO_INFERENCE_VPC_DNS",
      "Runtime",
      "Private IPv4 address of the DigitalOcean VPC resolver for a network-restricted inference key. Omit to use system DNS. Applies only to DigitalOcean inference from the app.",
    ),
    item(
      "OPENAI_API_KEY",
      "Runtime",
      "OpenAI Direct inference for selected jobs, generative photo edits and web audio. Billed by OpenAI. Remote helper credentials are separate.",
      secret,
    ),
    item(
      "SAMMY_AUTO_MEMORY",
      "Runtime",
      "Set off to pause automatic processing. Explicit requests can still run. Eligible messages can queue until resumed. Use profile settings to end learning. Keep web and workers consistent.",
      { choices: ["off", "on"] },
    ),
    item(
      "SAMMY_SHOW_PENDING_TYPED",
      "Web",
      "Default true. Show a member’s typed message while its display review is pending.",
      visible,
    ),
    item(
      "SAMMY_SHOW_PENDING_SPOKEN",
      "Web",
      "Default true. Show a member’s transcript while its display review is pending.",
      visible,
    ),
  ],
  "Private media": [
    item(
      "SPACES_REGION",
      "Runtime",
      "DigitalOcean Spaces region slug for the private bucket. Use three lowercase letters followed by digits.",
    ),
    item(
      "SPACES_BUCKET",
      "Runtime",
      "Private bucket dedicated to this installation. Include it in backup and restore trials.",
    ),
    item("SPACES_ACCESS_KEY_ID", "Runtime", "Access key restricted to this bucket.", secret),
    item("SPACES_SECRET_ACCESS_KEY", "Runtime", "Secret paired with the bucket access key.", secret),
  ],
  "Research and project computers": [
    item(
      "ACTION_GATEWAY_ENDPOINT_ID",
      "Runtime",
      "Action Gateway endpoint for web search. Review outbound access before enabling research.",
    ),
    item(
      "ACTION_GATEWAY_MODE",
      "Runtime",
      "Use oauth after scoped enrollment. Otherwise the server uses a token.",
      grants,
    ),
    item("ACTION_GATEWAY_TOKEN", "Runtime", "Gateway execution credential for token mode only.", secret),
    item(
      "SAMMY_MANAGED_MODEL_CONFIGS",
      "Runtime",
      "JSON object with a project map. Give each exact model selection a unique lowercase configuration UUID. Include the direct: prefix for OpenAI Direct.",
    ),
    item(
      "SAMMY_WORKSPACE_CONFIG_ID",
      "Runtime",
      "Lowercase verifier computer configuration UUID, distinct from every helper UUID. Its egress must be closed.",
    ),
    item(
      "SAMMY_WORKSPACE_AUTH",
      "Runtime",
      "Use oauth after scoped session enrollment. Otherwise the server uses a token.",
      grants,
    ),
    item(
      "SAMMY_WORKSPACE_TOKEN",
      "Runtime",
      "Harness session credential for token mode only. This does not supply model access.",
      secret,
    ),
    item(
      "SAMMY_PROJECT_DEADLINE_MINUTES",
      "Runtime",
      "Delegated project deadline in whole minutes, 5–180. Default 45. A direct project gets two thirds, with a 5 minute minimum.",
    ),
    item(
      "SAMMY_PROJECT_BUDGET_USD",
      "Runtime",
      "Optional nonnegative reservation ceiling for project web and image tools. This does not cap inference, infrastructure or total provider spend.",
    ),
    item(
      "SAMMY_PROJECT_WEB_CALL_USD",
      "Runtime",
      "Estimated reservation per project web call when a budget is set. Missing or invalid values block this tool.",
    ),
    item(
      "SAMMY_PROJECT_IMAGE_CALL_USD",
      "Runtime",
      "Estimated reservation per project image call when a budget is set. Missing or invalid values block this tool.",
    ),
  ],
  "Voice and handheld": [
    item(
      "FAMILY_VOICE_ENABLED",
      "Web",
      "Set to 1 to allow voice and browser dictation with OpenAI Direct. Off by default. Each needs separate household and profile permission.",
      flag,
    ),
    item(
      "DEVICE_PAIRING_ENABLED",
      "Web",
      "Set to 1 for new pairing codes. Off by default. Revoke active devices separately.",
      flag,
    ),
    item(
      "SAMMY_NOTE_TRANSCRIPTION",
      "Web",
      "Default file sends handheld notes to OpenAI after release. Setting live lets owners opt individual profiles into transcription during capture. The server receives audio during capture in both modes.",
      { choices: ["live", "file"] },
    ),
    item(
      "SAMMY_DECISIONS",
      "Web",
      "Default all. Both all and voice use OpenAI Direct for supported live call controls when configured. Set off to disable.",
      { choices: ["all", "voice", "off"] },
    ),
    item(
      "SAMMY_LIVE_SOL_FAST",
      "Web",
      "Optional premium DigitalOcean fast tier for eligible live Sol decisions. Default 0.",
      flag,
    ),
    item(
      "SAMMY_VOICE_TIMING",
      "Web",
      "Set to 1 for additional content-free timing diagnostics. Default 0.",
      flag,
    ),
    item(
      "TWENTY_QUESTIONS_ENGINE",
      "Web",
      "Default sol-category. The legacy engine remains available for comparison and older rounds.",
      { choices: ["sol-category", "legacy"] },
    ),
  ],
  "Google Workspace": [
    item("SAMMY_GOOGLE_CLIENT_ID", "Runtime", "OAuth client for this installation."),
    item("SAMMY_GOOGLE_CLIENT_SECRET", "Runtime", "Matching Google OAuth credential.", secret),
    item(
      "SAMMY_GOOGLE_REDIRECT_URI",
      "Runtime",
      "Exact site origin followed by /api/google/oauth/callback. Local testing uses localhost.",
    ),
    item(
      "SAMMY_GOOGLE_DATA_KEY",
      "Runtime",
      "Independent 32-byte random encryption key in unpadded base64url form. Preserve separately across restores.",
      secret,
    ),
    item("SAMMY_GOOGLE_GATEWAY_TOKEN", "Runtime", "Scoped credential for the custom Gateway provider.", secret),
    item(
      "SAMMY_GOOGLE_MCP_SECRET",
      "Runtime",
      "Independent random transport secret of at least 32 characters shared with the custom provider.",
      secret,
    ),
    item("SAMMY_GOOGLE_MCP_ENDPOINT", "Runtime", "Custom Gateway endpoint identifier."),
    item("SAMMY_GOOGLE_MCP_TOOL", "Runtime", "Registered tool name."),
  ],
  "Optional billing import and usage estimates": [
    item(
      "SAMMY_BILLING_HOUSEHOLD_ID",
      "Runtime",
      "Household UUID for deployment-managed billing imports. Owners may instead connect in Settings.",
    ),
    item("SAMMY_DO_BILLING_ACCOUNT", "Runtime", "DigitalOcean account reference such as do:team:<uuid>."),
    item("SAMMY_DO_BILLING_TOKEN", "Runtime", "DigitalOcean billing:read credential.", secret),
    item(
      "SAMMY_DO_BILLING_SCOPE",
      "Runtime",
      "Use entire-account or comma-separated exact Billing Insights descriptions or group descriptions.",
    ),
    item(
      "SAMMY_OPENAI_BILLING_PROJECT",
      "Runtime",
      "OpenAI project identifier used to filter the billing report.",
    ),
    item(
      "SAMMY_OPENAI_BILLING_KEY",
      "Runtime",
      "OpenAI organization admin key. Prefer avoiding this broad access unless you need the import.",
      secret,
    ),
    item(
      "SAMMY_USAGE_RATES",
      "Runtime",
      "Optional JSON by provider, model and unit. Values are USD per million units. Missing or unpriced units remain unknown.",
    ),
  ],
};

export const configEntries = Object.values(configuration).flat();

export function choiceErrors(env: Environment) {
  const warnings: string[] = [];
  for (const { name, choices } of configEntries) {
    if (choices && env[name] && !choices.includes(env[name]!))
      warnings.push(name + " expects " + choices.join(" or "));
  }
  return warnings;
}

export function optionWarnings(env: Environment) {
  const warnings = choiceErrors(env);
  for (const name of ["PORT", "WORKER_HEALTH_PORT"]) {
    const value = env[name];
    if (value && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535))
      warnings.push(name + " must be between 1 and 65535");
  }
  const deadline = Number(env.SAMMY_PROJECT_DEADLINE_MINUTES);
  if (env.SAMMY_PROJECT_DEADLINE_MINUTES && (!Number.isInteger(deadline) || deadline < 5 || deadline > 180))
    warnings.push("SAMMY_PROJECT_DEADLINE_MINUTES must be an integer between 5 and 180");
  if (env.SAMMY_PROJECT_BUDGET_USD?.trim()) {
    for (const name of [
      "SAMMY_PROJECT_BUDGET_USD",
      "SAMMY_PROJECT_WEB_CALL_USD",
      "SAMMY_PROJECT_IMAGE_CALL_USD",
    ]) {
      if (!env[name]?.trim() || !Number.isFinite(Number(env[name])) || Number(env[name]) < 0)
        warnings.push(name + " needs a nonnegative reservation amount");
    }
  }
  for (const key of ["SAMMY_USAGE_RATES", "SAMMY_MANAGED_MODEL_CONFIGS"]) {
    if (!env[key]) continue;
    try {
      const value = JSON.parse(env[key]);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    } catch {
      warnings.push(key + " needs a JSON object");
    }
  }
  return warnings;
}
