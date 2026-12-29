import { choiceErrors, optionWarnings } from "./configuration";
import { webOrigin } from "./web-origin";
import { existsSync } from "node:fs";
import gamePins from "../workspace/game-studio/upstream.json";
import { googleWorkspaceConfigured } from "./google-config";
import { features, type Allowed, type Feature } from "./household-access";
import {
  inferenceRoute,
  modelJobs,
  selectedModel,
  type ModelRole,
  type ModelSettings,
} from "./household-models";
import { inferenceRequirement, modelOptionAvailable, verifierConfig } from "./managed-config";

export { webOrigin };

export type Enrollment = { gateway?: boolean; workspace?: boolean };
export const enrollmentColumns = `EXISTS (SELECT 1 FROM public.action_gateway_grant WHERE singleton) AS gateway,
  EXISTS (SELECT 1 FROM public.workspace_grant WHERE singleton) AS workspace`;

export const profileFeatures = features.map((key) => "p.allow_" + key).join(", ");
export const householdFeatures = features.map((key) => "h.allow_" + key).join(", ");
export const profileRestrictions = features.map((key) => "p.permit_" + key).join(", ");

export type Service =
  | Feature
  | "chat"
  | "review"
  | "storage"
  | "memory"
  | "automatic"
  | "pairing"
  | "photo"
  | "webImages"
  | "notes"
  | "streamNotes";
export type ServiceCheck = { ready: boolean; needs: string[] };
export type Installation = Record<Service, ServiceCheck>;

export function projectCallback(raw?: string) {
  const url = webOrigin(raw);
  if (url?.protocol !== "https:" || url.port) return;
  if (/^(localhost\.?|127\..*|0\.0\.0\.0|\[::1\])$/.test(url.hostname)) return;
  return new URL("/api/project-tools/mcp", url);
}

function check(...requirements: Array<string | boolean | ServiceCheck | undefined>): ServiceCheck {
  const needs = new Set<string>();
  for (const item of requirements) {
    if (typeof item === "string") needs.add(item);
    else if (typeof item === "object") for (const missing of item.needs) needs.add(missing);
  }
  return { ready: needs.size === 0, needs: [...needs] };
}

function databaseSetting(env: NodeJS.ProcessEnv) {
  if (!env.DATABASE_URL?.trim()) return !(env.PGHOST && env.PGDATABASE) && "Runtime database connection";
  try {
    const url = new URL(env.DATABASE_URL);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      (!url.hostname && !url.searchParams.has("host")) ||
      url.password === "ENCODED_RUNTIME_PASSWORD"
    )
      throw new Error();
    if (
      env.DATABASE_CA &&
      Array.from(url.searchParams.keys()).some((key) => /^ssl(?:mode|cert|key|rootcert)?$/i.test(key))
    )
      return "DATABASE_CA without conflicting URL SSL settings";
  } catch {
    return "A valid PostgreSQL runtime URL with local placeholders replaced";
  }
}

export function basicSetup(env = process.env) {
  return check(
    databaseSetting(env),
    Boolean(env.SAMMY_BIND_HOST && !["127.0.0.1", "0.0.0.0"].includes(env.SAMMY_BIND_HOST)) &&
      "A supported SAMMY_BIND_HOST",
    env.SAMMY_BIND_HOST === "0.0.0.0" &&
      webOrigin(env.BETTER_AUTH_URL)?.protocol !== "https:" &&
      "Bind to loopback for local HTTP",
    Boolean(env.PORT && (!/^\d+$/.test(env.PORT) || +env.PORT < 1 || +env.PORT > 65535)) &&
      "PORT between 1 and 65535",
    !webOrigin(env.BETTER_AUTH_URL) && "BETTER_AUTH_URL with HTTPS or loopback HTTP",
    (env.BETTER_AUTH_SECRET?.trim().length ?? 0) < 32 &&
      "BETTER_AUTH_SECRET with at least 32 random characters",
  );
}

// Run before opening a listener or starting background work. An absent
// optional service is safe. An unknown switch value can silently change
// behavior, for example enabling automatic learning after a typo in "off".
export function serviceStartup(env = process.env) {
  const configuration = check(
    basicSetup(env),
    Boolean(env.OWNER_EMAIL || env.OWNER_PASSWORD || env.RUNTIME_DB_ROLE) &&
      "Remove bootstrap settings from the web and worker environment",
    Boolean(
      env.WORKER_HEALTH_PORT &&
      (!/^\d+$/.test(env.WORKER_HEALTH_PORT) || +env.WORKER_HEALTH_PORT < 1 || +env.WORKER_HEALTH_PORT > 65535),
    ) && "WORKER_HEALTH_PORT between 1 and 65535",
    ...choiceErrors(env),
  );
  const warnings = optionWarnings(env).filter(
    (value) => !configuration.needs.includes(value) && !/^(PORT|WORKER_HEALTH_PORT) must be /.test(value),
  );
  return { ...configuration, warnings };
}

export function bundlesInstalled() {
  return (
    ["x86_64", "aarch64"].every((arch) => existsSync(`workspace/bundles/${arch}.zip`)) &&
    Object.keys(gamePins).every((name) => existsSync(`workspace/bundles/game-studio/${name}`))
  );
}

// These are configuration checks, never test calls. A selected model can
// still be restricted by a provider, quota, contract, or team enrollment.
export function installation(
  models: ModelSettings = {},
  enrolled: Enrollment = {},
  env = process.env,
): Installation {
  const demo = env.SAMMY_LOCAL_DEMO === "1";
  const has = (name: string) => Boolean(env[name]?.trim());
  const role = (job: ModelRole) => {
    const choice = selectedModel(models, job);
    if (!choice) return check("Choose a supported model for " + modelJobs[job].label);
    if (job !== "project") return check(inferenceRequirement(inferenceRoute(choice), env));
    return check(
      !modelOptionAvailable(job, choice, env) &&
        "Unique lowercase UUID in SAMMY_MANAGED_MODEL_CONFIGS for the selected project model",
    );
  };
  const direct = check(!has("OPENAI_API_KEY") && "OPENAI_API_KEY");
  const external = check(demo && "Disabled in the offline demo");
  const review = role("review");
  const visualReview = role("visualReview");
  const chat = check(role("sammy"), review);
  const voice = check(external, direct, env.FAMILY_VOICE_ENABLED !== "1" && "FAMILY_VOICE_ENABLED=1");
  const storage = check(
    external,
    !/^[a-z]{3}\d+$/.test(env.SPACES_REGION ?? "") && "SPACES_REGION",
    ...["SPACES_BUCKET", "SPACES_ACCESS_KEY_ID", "SPACES_SECRET_ACCESS_KEY"].map((key) => !has(key) && key),
  );
  const workspace = check(
    external,
    chat,
    role("project"),
    role("projectReview"),
    visualReview,
    !verifierConfig(env) && "Distinct lowercase UUID in SAMMY_WORKSPACE_CONFIG_ID for the verifier",
    !projectCallback(env.BETTER_AUTH_URL) && "Public HTTPS BETTER_AUTH_URL on port 443",
    Boolean(env.SAMMY_WORKSPACE_AUTH && !["oauth", "token"].includes(env.SAMMY_WORKSPACE_AUTH)) &&
      "SAMMY_WORKSPACE_AUTH set to oauth or token",
    env.SAMMY_WORKSPACE_AUTH === "oauth"
      ? !enrolled.workspace && "Workspace OAuth enrollment"
      : !has("SAMMY_WORKSPACE_TOKEN") && "SAMMY_WORKSPACE_TOKEN or OAuth enrollment",
    has("SAMMY_MANAGED_MODEL_CONFIGS") &&
      env.SAMMY_WEB_WORKERS !== "off" &&
      !bundlesInstalled() &&
      "Worker runtime bundles (pnpm bundles)",
  );
  const memory = check(external, review, role("memory"), role("memoryReview"));
  const images = check(storage, chat, role("image"), visualReview);
  const web = check(
    external,
    !has("ACTION_GATEWAY_ENDPOINT_ID") && "ACTION_GATEWAY_ENDPOINT_ID",
    Boolean(env.ACTION_GATEWAY_MODE && !["oauth", "token"].includes(env.ACTION_GATEWAY_MODE)) &&
      "ACTION_GATEWAY_MODE set to oauth or token",
    env.ACTION_GATEWAY_MODE === "oauth"
      ? !enrolled.gateway && "Action Gateway OAuth enrollment"
      : !has("ACTION_GATEWAY_TOKEN") && "ACTION_GATEWAY_TOKEN or OAuth enrollment",
  );
  const devices = check(voice, chat);
  return {
    chat,
    review,
    storage,
    workspace,
    images,
    devices,
    memory,
    web,
    webImages: check(web, storage, review, visualReview),
    photo: check(images, role("imageEdit")),
    dictation: voice,
    streamNotes: check(devices, env.SAMMY_NOTE_TRANSCRIPTION !== "live" && "SAMMY_NOTE_TRANSCRIPTION=live"),
    pairing: check(devices, env.DEVICE_PAIRING_ENABLED !== "1" && "DEVICE_PAIRING_ENABLED=1"),
    google: check(external, !googleWorkspaceConfigured(env) && "Google OAuth, encryption and gateway settings"),
    weather: external,
    location: external,
    automatic: check(
      memory,
      env.SAMMY_AUTO_MEMORY === "off" &&
        "Automatic processing paused by the operator. Eligible messages can wait until it resumes.",
    ),
    notes: check(review, external),
  };
}

/** Narrow already-authorized values in place. Never use this to grant access. */
export function restrictToInstallation<
  T extends Partial<Allowed> & {
    memory_enabled?: boolean;
    use_current_location?: boolean;
    allow_auto_memory?: boolean;
  },
>(profile: T, status: Installation): T {
  for (const id of features) {
    const column = `allow_${id}` as const;
    if (profile[column] && !status[id].ready) profile[column] = false;
  }
  if (profile.use_current_location && !profile.allow_location) profile.use_current_location = false;
  if (profile.memory_enabled && !status.memory.ready) profile.memory_enabled = false;
  if (profile.allow_auto_memory && !status.automatic.ready) profile.allow_auto_memory = false;
  return profile;
}
