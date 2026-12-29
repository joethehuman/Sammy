import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { scopedDb, setProfileScope } from "./db-scope";
import { uuid, type HouseholdActor } from "./household";
import { startWorkerLoop } from "./worker-loop";

export const billingProviders = ["digitalocean", "openai"] as const;
export type BillingProvider = (typeof billingProviders)[number];
type Daily = Record<string, number>;
type Config =
  | { provider: "openai"; key: string; project: string }
  | { provider: "digitalocean"; key: string; account: string; labels: string[] | null };
type BillingLease = { billing_target: string | null; billing_scope: string | null; sealed_key: Buffer | null };
type BillingFailure =
  | "billing-invalid"
  | "billing-access"
  | "billing-unmatched"
  | "billing-unavailable"
  | "billing-changed";

export class BillingConnectionError extends Error {
  constructor(readonly notice: BillingFailure) {
    super(notice);
  }
}

function configuration(
  provider: BillingProvider,
  key: string,
  target: string,
  scope: string | null,
): Config | null {
  if (!/^[a-zA-Z0-9_-]{16,512}$/.test(key)) return null;
  if (provider === "openai") {
    return /^proj_[A-Za-z0-9_-]{1,128}$/.test(target) ? { provider, key, project: target } : null;
  }
  if (!/^do:(team|teamgroup):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(target)) return null;
  if (scope === "entire-account") return { provider, key, account: target, labels: null };
  const labels = scope
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return labels?.length ? { provider, key, account: target, labels } : null;
}

function legacyConfiguration(household: string, provider: BillingProvider) {
  if (process.env.SAMMY_BILLING_HOUSEHOLD_ID !== household) return null;
  return provider === "openai"
    ? configuration(
        provider,
        process.env.SAMMY_OPENAI_BILLING_KEY ?? "",
        process.env.SAMMY_OPENAI_BILLING_PROJECT ?? "",
        null,
      )
    : configuration(
        provider,
        process.env.SAMMY_DO_BILLING_TOKEN ?? "",
        process.env.SAMMY_DO_BILLING_ACCOUNT ?? "",
        process.env.SAMMY_DO_BILLING_SCOPE ?? null,
      );
}

export function deploymentBilling(household: string, provider: BillingProvider) {
  const config = legacyConfiguration(household, provider);
  return config
    ? { scope: config.provider === "digitalocean" && !config.labels ? "entire-account" : null }
    : null;
}

function billingEncryptionKey() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new BillingConnectionError("billing-unavailable");
  return Buffer.from(hkdfSync("sha256", secret, "", "sammy:billing-connection:v1", 32));
}

function binding(household: string, provider: BillingProvider, target: string, scope: string | null) {
  return Buffer.from(JSON.stringify([household, provider, target, scope]));
}

function sealKey(key: string, aad: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", billingEncryptionKey(), nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

function openConnection(household: string, provider: BillingProvider, row: BillingLease) {
  const { sealed_key, billing_target, billing_scope } = row;
  if (!sealed_key || !billing_target) throw new BillingConnectionError("billing-invalid");
  const decipher = createDecipheriv("aes-256-gcm", billingEncryptionKey(), sealed_key.subarray(0, 12));
  decipher.setAAD(binding(household, provider, billing_target, billing_scope));
  decipher.setAuthTag(sealed_key.subarray(12, 28));
  const key = Buffer.concat([decipher.update(sealed_key.subarray(28)), decipher.final()]).toString("utf8");
  const config = configuration(provider, key, billing_target, billing_scope);
  if (!config) throw new BillingConnectionError("billing-invalid");
  return config;
}

const dayMs = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function json(url: URL, key: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new BillingConnectionError(
      [400, 401, 403, 404].includes(response.status) ? "billing-access" : "billing-unavailable",
    );
  }
  return response.json();
}

async function openAICosts(
  config: Extract<Config, { provider: "openai" }>,
  first: number,
  last: number,
  signal: AbortSignal,
) {
  const daily: Daily = {};
  let cursor: string | undefined;
  for (let i = 0; i < 30; i++) {
    const url = new URL("https://api.openai.com/v1/organization/costs");
    url.searchParams.set("start_time", String(first / 1000));
    url.searchParams.set("end_time", String(last / 1000));
    url.searchParams.set("limit", "60");
    url.searchParams.append("project_ids[]", config.project);
    url.searchParams.append("group_by[]", "project_id");
    if (cursor) url.searchParams.set("page", cursor);
    const result = await json(url, config.key, signal);
    if (!Array.isArray(result.data)) throw new Error("Invalid OpenAI billing response");
    for (const bucket of result.data) {
      if (!Number.isFinite(bucket.start_time) || !Array.isArray(bucket.results))
        throw new Error("Invalid billing bucket");
      const amount = bucket.results.reduce(
        (sum: number, line: { project_id?: string; amount?: { value: number; currency: string } }) => {
          if (
            line.project_id !== config.project ||
            line.amount?.currency?.toLowerCase() !== "usd" ||
            !Number.isFinite(line.amount.value)
          )
            throw new Error("Invalid OpenAI billing amount");
          return sum + line.amount.value;
        },
        0,
      );
      daily[day(bucket.start_time * 1000)] = amount;
    }
    if (!result.has_more) return daily;
    if (typeof result.next_page !== "string" || !result.next_page || result.next_page === cursor) break;
    cursor = result.next_page;
  }
  throw new Error("OpenAI billing pagination incomplete");
}

async function digitalOceanCosts(
  config: Extract<Config, { provider: "digitalocean" }>,
  first: number,
  last: number,
  signal: AbortSignal,
) {
  const daily: Daily = {};
  let matched = false;
  for (let start = first; start < last; start += 29 * dayMs) {
    const end = Math.min(start + 29 * dayMs, last);
    let pageCount = 1;
    for (let page = 1; page <= pageCount; page++) {
      const url = new URL(
        `https://api.digitalocean.com/v2/billing/${config.account}/insights/${day(start)}/${day(end)}`,
      );
      url.searchParams.set("per_page", "200");
      url.searchParams.set("page", String(page));
      const result = await json(url, config.key, signal);
      // An empty date range can return only current_page.
      if (
        page === 1 &&
        Number(result.current_page) === 1 &&
        result.data_points == null &&
        Number(result.total_items ?? 0) === 0 &&
        Number(result.total_pages ?? 0) === 0
      )
        break;
      const pages =
        typeof result.total_pages === "string" && /^\d+$/.test(result.total_pages)
          ? Number(result.total_pages)
          : result.total_pages;
      if (!Array.isArray(result.data_points) || !Number.isInteger(pages) || pages < 0 || pages > 80)
        throw new Error("Invalid DigitalOcean billing response");
      pageCount = pages;
      for (const line of result.data_points) {
        const date = line.start_date;
        if (typeof date !== "string" || date < day(start) || date >= day(end)) continue;
        if (
          config.labels &&
          !config.labels.includes(line.description) &&
          !config.labels.includes(line.group_description)
        )
          continue;
        if (typeof line.total_amount !== "string" || !/^-?\d+(\.\d+)?$/.test(line.total_amount))
          throw new Error("Invalid DigitalOcean billing amount");
        matched = true;
        // Billing Insights posts the discount as its own adjustment. Usage SKUs
        // can also have negative day-over-day corrections, which still count.
        const usage = line.sku === "1-DO-ADJMT-0DISC" ? 0 : Number(line.total_amount);
        daily[date] = (daily[date] ?? 0) + usage;
      }
    }
  }
  if (config.labels && !matched) throw new BillingConnectionError("billing-unmatched");
  return { beforeDiscounts: daily };
}

function recentCosts(config: Config, signal: AbortSignal) {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const today = Math.floor(now / dayMs) * dayMs;
  const first = today - 59 * dayMs;
  return config.provider === "openai"
    ? openAICosts(config, first, now, signal)
    : digitalOceanCosts(config, first, today, signal);
}

function ownerBilling(actor: HouseholdActor) {
  if (actor.role !== "owner") throw new Error("Household admin required");
  return scopedDb("", actor.userId);
}

export async function connectBilling(
  actor: HouseholdActor,
  provider: BillingProvider,
  key: string,
  target: string,
  rawScope: string,
) {
  const db = ownerBilling(actor);
  const scope = provider === "digitalocean" ? rawScope.trim() : null;
  if (scope && (scope.length > 2400 || /[\x00-\x1f\x7f]/.test(scope)))
    throw new BillingConnectionError("billing-invalid");
  const config = configuration(provider, key, target, scope);
  if (!config) throw new BillingConnectionError("billing-invalid");
  const {
    rows: [previous],
  } = await db.query<{ sealed_key: Buffer | null }>(
    "SELECT sealed_key FROM household_billing WHERE household_id=$1 AND provider=$2",
    [actor.householdId, provider],
  );
  if (!previous?.sealed_key && legacyConfiguration(actor.householdId, provider))
    throw new BillingConnectionError("billing-unavailable");
  const sealed = sealKey(key, binding(actor.householdId, provider, target, scope));
  const signal = AbortSignal.timeout(25_000);
  if (config.provider === "openai") {
    const project = await json(
      new URL(`https://api.openai.com/v1/organization/projects/${config.project}`),
      key,
      signal,
    );
    if (project.id !== config.project) throw new BillingConnectionError("billing-access");
  }
  const daily = await recentCosts(config, signal);
  const result = await db.query(
    `INSERT INTO household_billing
     (household_id,provider,billing_target,billing_scope,sealed_key,daily,last_success)
     VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (household_id,provider) DO UPDATE SET
       billing_target=EXCLUDED.billing_target,billing_scope=EXCLUDED.billing_scope,sealed_key=EXCLUDED.sealed_key,
       daily=EXCLUDED.daily,last_attempt=now(),last_success=now(),failed=false
     WHERE household_billing.sealed_key IS NOT DISTINCT FROM $7::bytea`,
    [actor.householdId, provider, target, scope, sealed, JSON.stringify(daily), previous?.sealed_key ?? null],
  );
  if (!result.rowCount) throw new BillingConnectionError("billing-changed");
}

export async function disconnectBilling(actor: HouseholdActor, provider: BillingProvider) {
  const result = await ownerBilling(actor).query(
    `UPDATE household_billing SET billing_target=NULL,billing_scope=NULL,sealed_key=NULL,daily='{}',
      last_success=NULL,last_attempt='-infinity',failed=false
     WHERE household_id=$1 AND provider=$2 AND sealed_key IS NOT NULL`,
    [actor.householdId, provider],
  );
  if (!result.rowCount) throw new BillingConnectionError("billing-changed");
}

async function sync(household: string, provider: BillingProvider, legacy?: Config) {
  const {
    rows: [connection],
  } = await billingTransaction(household, (client) =>
    legacy
      ? client.query<BillingLease>(
          `INSERT INTO household_billing (household_id,provider) VALUES ($1,$2)
       ON CONFLICT (household_id,provider) DO UPDATE SET last_attempt=now()
       WHERE household_billing.sealed_key IS NULL AND household_billing.last_attempt <= now()-interval '1 hour'
       RETURNING sealed_key,billing_target,billing_scope`,
          [household, provider],
        )
      : client.query<BillingLease>(
          `UPDATE household_billing SET last_attempt=now()
       WHERE household_id=$1 AND provider=$2 AND sealed_key IS NOT NULL AND last_attempt <= now()-interval '1 hour'
       RETURNING sealed_key,billing_target,billing_scope`,
          [household, provider],
        ),
  );
  if (!connection) return;
  try {
    const config = legacy ?? openConnection(household, provider, connection);
    const daily = await recentCosts(config, AbortSignal.timeout(25_000));
    await billingTransaction(household, (client) =>
      client.query(
        `UPDATE household_billing SET daily=$4,last_success=now(),failed=false
       WHERE household_id=$1 AND provider=$2 AND sealed_key IS NOT DISTINCT FROM $3::bytea`,
        [household, provider, connection.sealed_key, JSON.stringify(daily)],
      ),
    );
  } catch {
    await billingTransaction(household, (client) =>
      client.query(
        `UPDATE household_billing SET failed=true
       WHERE household_id=$1 AND provider=$2 AND sealed_key IS NOT DISTINCT FROM $3::bytea`,
        [household, provider, connection.sealed_key],
      ),
    );
  }
}

function billingTransaction<T>(household: string, run: (client: PoolClient) => Promise<T>) {
  return transaction(async (client) => {
    await setProfileScope(client, "");
    await client.query("SELECT set_config('sammy.billing_household',$1,true)", [household]);
    return run(client);
  });
}

export function startBillingWorker() {
  const household = process.env.SAMMY_BILLING_HOUSEHOLD_ID ?? "";
  const configured = uuid.test(household)
    ? billingProviders
        .map((provider) => legacyConfiguration(household, provider))
        .filter((config) => config !== null)
    : [];
  const warn = () => console.warn("Household billing sync unavailable");
  async function syncSaved(signal: AbortSignal) {
    const { rows } = await scopedDb("").query<{ household_id: string; provider: BillingProvider }>(
      "SELECT household_id,provider FROM public.sammy_due_billing_connections()",
    );
    for (const { household_id, provider } of rows) {
      if (signal.aborted) break;
      await sync(household_id, provider).catch(warn);
    }
  }
  return startWorkerLoop(
    async (signal) => {
      await Promise.all([
        syncSaved(signal).catch(warn),
        ...configured.map((config) => sync(household, config.provider, config).catch(warn)),
      ]);
    },
    60_000,
    "Household billing sync unavailable",
    2_000,
  );
}
