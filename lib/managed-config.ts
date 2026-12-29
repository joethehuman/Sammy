import type { ManagedRole } from "./managed-provider";
import { inferenceRoute, modelJobs, type ModelRole } from "./household-models";
import { isIPv4 } from "node:net";

// PostgreSQL returns UUIDs in lowercase. Keeping the exact representation in
// config and receipts also prevents case variants from bypassing uniqueness.
const configId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
let cachedValue: string | undefined;
let cached: Record<string, Record<string, unknown>> = {};

function modelConfigs(raw: string | undefined) {
  if (raw !== cachedValue) {
    cachedValue = raw;
    try {
      const value = raw && JSON.parse(raw);
      cached = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      cached = {};
    }
  }
  return cached;
}

function helperConfigs(role: ManagedRole, env: NodeJS.ProcessEnv) {
  const group = modelConfigs(env.SAMMY_MANAGED_MODEL_CONFIGS)[role];
  return group && typeof group === "object" && !Array.isArray(group) ? group : {};
}

function sameId(id: unknown, config: string) {
  return typeof id === "string" && id.toLowerCase() === config;
}

export function verifierConfig(env = process.env) {
  const id = env.SAMMY_WORKSPACE_CONFIG_ID;
  if (!id || !configId.test(id)) return;
  if (Object.values(helperConfigs("project", env)).some((helper) => sameId(helper, id))) return;
  return id;
}

export function configForModel(role: ManagedRole, model: string | undefined, env = process.env) {
  if (!model || !modelJobs[role].options.includes(model)) return;
  const group = helperConfigs(role, env);
  if (!Object.hasOwn(group, model)) return;
  const config = group[model];
  if (typeof config !== "string" || !configId.test(config) || sameId(env.SAMMY_WORKSPACE_CONFIG_ID, config))
    return;
  if (Object.values(group).filter((id) => sameId(id, config)).length !== 1) return;
  return config;
}

export function expectedManagedModel(role: ManagedRole, config: string, env = process.env) {
  const model = Object.entries(helperConfigs(role, env)).find(([, id]) => id === config)?.[0];
  return model && configForModel(role, model, env) === config ? model : undefined;
}

// The provider can restrict one key to a subset of the catalog. Keep the
// operator's restrictions in force on saved choices and accepted work too.
export function inferenceRequirement(route: ReturnType<typeof inferenceRoute>, env = process.env) {
  if (!env[route.key]?.trim()) return route.key;
  if (route.provider !== "digitalocean") return;
  const allowed = env.DO_INFERENCE_MODELS;
  if (allowed !== undefined && !allowed.split(",").some((entry) => entry.trim() === route.model))
    return "A model included in DO_INFERENCE_MODELS";
  const resolver = env.DO_INFERENCE_VPC_DNS?.trim();
  if (resolver && (!isIPv4(resolver) || !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(resolver)))
    return "A private IPv4 resolver in DO_INFERENCE_VPC_DNS";
}

export function modelOptionAvailable(role: ModelRole, model: string, env = process.env) {
  if (!modelJobs[role].options.includes(model)) return false;
  // A remote project computer has its own model credential. Local roles
  // always need the exact provider key even when it is the default choice.
  if (role === "project") return Boolean(configForModel("project", model, env));
  return !inferenceRequirement(inferenceRoute(model), env);
}
