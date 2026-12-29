import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { projectCallback } from "./installation";
import { boundedBytes } from "./family-inference";
import { senderToken } from "./harness-sender";
import { harnessHttpError } from "./project-trace";
import { inferenceRoute } from "./household-models";
import { projectToolActivity, type ProjectActivity } from "./project-activity";
import projectRouter from "../infra/workspace-router.json";

export type ManagedRole = "project";
export const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const firstCursor = "00000000000000000000000000";
const host = "https://api.digitalocean.com/v2/harness-runtime";
const projectRoute = "router:" + projectRouter.name;
const routedModels = new Set([
  ...projectRouter.policies.flatMap((policy) => policy.models),
  ...projectRouter.fallback_models,
]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function keys(value: unknown, allowed: string[]) {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

function matchesProjectTools(spec: Record<string, unknown>, endpoint: URL) {
  if (!Array.isArray(spec.tools) || spec.tools.length !== 1) return false;
  const server = record(spec.tools[0]);
  const auth = record(server.auth);
  const slot = record(record(spec.secrets).FAMILY_MCP_TOKEN);
  return (
    keys(server, ["name", "url", "auth"]) &&
    server.name === "family" &&
    server.url === endpoint.href &&
    keys(server.auth, ["header", "secret"]) &&
    (auth.header === undefined || auth.header === "Authorization") &&
    auth.secret === "FAMILY_MCP_TOKEN" &&
    keys(slot, ["url", "scheme"]) &&
    slot.url === endpoint.href &&
    (slot.scheme === undefined || slot.scheme === "bearer")
  );
}

export function managedModel(manifest: unknown, role: ManagedRole, selection?: string): string {
  const spec = record(manifest);
  const env = record(spec.env);
  const permissions = record(spec.permissions);
  const hosts = record(spec.egress).allow_hosts;
  const route = inferenceRoute(selection ?? "");
  const base = route.base;
  const inferenceHost = new URL(base).hostname;
  const secret = record(record(spec.secrets).OPENAI_API_KEY);
  const model = env.MODEL;
  const endpoint = projectCallback(process.env.BETTER_AUTH_URL);
  if (role !== "project" || !endpoint || !matchesProjectTools(spec, endpoint))
    throw new Error("Managed project configuration requires native tools.");
  const expectedHosts = [inferenceHost, endpoint.hostname];
  if (
    spec.agent !== "opencode" ||
    !keys(spec, ["agent", "env", "egress", "size", "secrets", "idle_timeout", "permissions", "tools"]) ||
    !keys(spec.permissions, ["default"]) ||
    permissions.default !== "allow" ||
    !keys(spec.egress, ["allow_hosts"]) ||
    !Array.isArray(hosts) ||
    hosts.length !== expectedHosts.length ||
    !expectedHosts.every((host) => hosts.includes(host)) ||
    !keys(spec.secrets, ["OPENAI_API_KEY", "FAMILY_MCP_TOKEN"]) ||
    !keys(secret, ["url"]) ||
    secret.url !== base ||
    !keys(env, ["MODEL", "OPENAI_BASE_URL"]) ||
    env.OPENAI_BASE_URL !== base ||
    typeof model !== "string" ||
    (selection !== undefined && model !== route.model) ||
    !(model === projectRoute || /^[a-z0-9][a-z0-9.-]*$/.test(model))
  )
    throw new Error("Managed OpenCode configuration violates the family computer policy.");
  return model;
}

export class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly operation = "request",
  ) {
    super("Managed Harness HTTP " + status);
  }
}

export class HarnessCapacityError extends Error {
  constructor() {
    super("Harness project computer capacity reached");
  }
}

export type ManagedProjectRetryReason =
  | "native_rate_limit"
  | "native_upstream_http_502"
  | "native_upstream_http_503"
  | "native_upstream_http_504";

export class ManagedProjectRetryPending extends Error {
  constructor(
    readonly reason: ManagedProjectRetryReason,
    readonly retryAfterSeconds: number,
  ) {
    super("Managed project provider needs time to recover");
  }
}

export class ManagedProjectConnectionPending extends Error {
  constructor(readonly reason: "event_auth" | "event_transport" | "event_timeout") {
    super("Managed project event connection is temporarily unavailable");
  }
}

class ManagedEventAuthorizationError extends Error {
  constructor() {
    super("Managed event authorization unavailable");
  }
}

export async function checkSessionQuota(response: Response) {
  // The same HTTP status also represents a duplicate session name. Only the
  // documented quota response permits a deferred job in the queue.
  const body = new Response(response.body, { headers: response.headers });
  const failure = await boundedBytes(body, 16000)
    .then((bytes) => JSON.parse(bytes.toString()))
    .catch(() => null);
  if (failure?.id === "session_quota_exceeded") {
    harnessHttpError("/sessions", "POST", response.status, "session_quota_exceeded");
    throw new HarnessCapacityError();
  }
}

async function request(
  path: string,
  init: RequestInit,
  signal: AbortSignal,
  credential?: string,
  projectEvents = false,
) {
  const send = (token: string) =>
    fetch(host + path, {
      ...init,
      cache: "no-store",
      redirect: "error",
      signal,
      headers: { ...init.headers, Authorization: "Bearer " + token },
    });
  const authorize = async (rejected?: string) => {
    try {
      return await senderToken(rejected, "workspace");
    } catch (error) {
      if (projectEvents) throw new ManagedEventAuthorizationError();
      throw error;
    }
  };
  const token = credential ?? (await authorize());
  let res = await send(token);
  if (res.status === 401 && !credential) {
    await res.body?.cancel();
    res = await send(await authorize(token));
  }
  if (!res.ok) {
    if (path === "/sessions" && init.method === "POST" && res.status === 409) {
      await checkSessionQuota(res);
    } else await res.body?.cancel();
    harnessHttpError(path, init.method, res.status);
    const op = path.split("?")[0].split("/").at(-1) ?? "";
    throw new ProviderError(
      res.status,
      ["input", "cancel", "events", "sessions", "resume"].includes(op) ? op : "lookup",
    );
  }
  return res;
}

export async function providerJson(
  path: string,
  method: string,
  body?: object,
  signal?: AbortSignal,
  credential?: string,
) {
  const timeout = AbortSignal.timeout(12_000);
  const res = await request(
    path,
    {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    signal ? AbortSignal.any([signal, timeout]) : timeout,
    credential,
  );
  return res.status === 204 ? {} : JSON.parse((await boundedBytes(res, 1_000_000)).toString());
}

const configs = new Map<string, { expires: number; model: string }>();
export async function verifiedModel(
  config: string,
  role: ManagedRole,
  signal: AbortSignal,
  selection?: string,
) {
  const key = role + ":" + config + ":" + (selection ?? "");
  const hit = configs.get(key);
  if (hit && hit.expires > Date.now()) return hit.model;
  const { config: stored } = await providerJson("/configs/" + config, "GET", undefined, signal);
  if (stored?.id !== config) throw new Error("Unexpected managed configuration");
  const model = managedModel(stored.manifest, role, selection);
  configs.set(key, { model, expires: Date.now() + 30_000 });
  return model;
}

type Session = { name: string; config_id: string; session_id: string; status: string };
export function bindingName(id: string) {
  return "sammy-" + id;
}
function checkedSession(session: Session, name: string, config: string) {
  if (session?.config_id !== config || session.name !== name || !uuid.test(session.session_id))
    throw new Error("Unexpected managed session identity");
  return session;
}

export async function configureProjectTools(
  id: string,
  remote: string,
  config: string,
  token: string,
  signal: AbortSignal,
  credential: string,
) {
  const path = "/sessions/" + remote;
  // A secrets section replaces the full set. An empty object retains the
  // inference credential, and a string rotates the existing URL-bound slot.
  const manifest_yaml = JSON.stringify({ secrets: { OPENAI_API_KEY: {}, FAMILY_MCP_TOKEN: token } });
  const receipt = await providerJson(path, "PATCH", { manifest_yaml }, signal, credential);
  checkedSession(receipt.session, bindingName(id), config);
  if (receipt.session.session_id !== remote) throw new Error("Unexpected managed session identity");
  if (receipt.outcome === "UNCHANGED") return;
  const updateId = receipt.session.update?.update_id;
  if (receipt.outcome !== "ACCEPTED" || !uuid.test(updateId))
    throw new Error("Missing project tool configuration receipt");
  for (;;) {
    await wait(2_000, undefined, { signal });
    const state = await providerJson(path, "GET", undefined, signal, credential);
    const session = state.session ?? state;
    checkedSession(session, bindingName(id), config);
    if (session.session_id !== remote || session.update?.update_id !== updateId)
      throw new Error("Project tool configuration changed during setup");
    if (session.update.state === "APPLIED" || session.update.state === "APPLIED_RESTARTED") return;
    if (session.update.state === "FAILED") throw new Error("Project tool configuration was refused");
  }
}

export async function findManagedSession(
  name: string,
  config: string,
  signal?: AbortSignal,
  credential?: string,
): Promise<Session | undefined> {
  const data = await providerJson(
    "/sessions?name=" + encodeURIComponent(name),
    "GET",
    undefined,
    signal,
    credential,
  );
  if (!Array.isArray(data.sessions)) throw new Error("Invalid managed session list");
  const s = data.sessions.find((s: Session) => s.name === name);
  return s && checkedSession(s, name, config);
}

export async function removeManagedSession(id: string, config: string, remote: string | null) {
  const name = bindingName(id);
  let found: Session | undefined;
  try {
    if (remote) {
      const data = await providerJson("/sessions/" + remote, "GET");
      found = checkedSession(data.session ?? data, name, config);
      if (found.session_id !== remote) throw new Error("Unexpected managed cleanup identity");
    } else {
      found = await findManagedSession(name, config);
    }
    if (found && found.status !== "SESSION_STATUS_DESTROYED")
      await providerJson("/sessions/" + found.session_id, "DELETE");
  } catch (error) {
    if (!(error instanceof ProviderError && error.status === 404)) throw error;
  }
}

export async function provisionManaged(id: string, config: string, signal: AbortSignal, credential?: string) {
  const name = bindingName(id);
  try {
    const data = await providerJson("/sessions", "POST", { name, config_id: config }, signal, credential);
    return checkedSession(data.session ?? data, name, config).session_id;
  } catch (error) {
    if (!(error instanceof ProviderError && error.status === 409)) throw error;
    const found = await findManagedSession(name, config, signal, credential);
    if (!found) throw error;
    return found.session_id;
  }
}

export class MissingManagedComputer extends Error {}

export async function managedStatus(id: string, remote: string, config: string, signal: AbortSignal) {
  const data = await providerJson("/sessions/" + remote, "GET", undefined, signal);
  const session = checkedSession(data.session ?? data, bindingName(id), config);
  if (session.session_id !== remote) throw new Error("Unexpected managed readiness identity");
  return session.status;
}

export async function readyManaged(id: string, remote: string, config: string, signal: AbortSignal) {
  const path = "/sessions/" + remote;
  try {
    await pollReady(id, remote, config, path, signal);
  } catch (error) {
    // The caller's time budget, not a poll count, decides when a boot is too slow.
    if (error instanceof Error && error.name === "TimeoutError")
      throw new Error("Managed computer readiness timeout");
    throw error;
  }
}

async function pollReady(id: string, remote: string, config: string, path: string, signal: AbortSignal) {
  for (let i = 0; ; i++) {
    const state = await managedStatus(id, remote, config, signal);
    if (state === "SESSION_STATUS_READY" || state === "SESSION_STATUS_DETACHED") return;
    if (["SESSION_STATUS_DESTROYED", "SESSION_STATUS_FAILED"].includes(state))
      throw new MissingManagedComputer("Managed computer was removed");
    if (state === "SESSION_STATUS_PAUSED") {
      try {
        await providerJson(path + "/resume", "POST", undefined, signal);
      } catch (error) {
        if (!(error instanceof ProviderError && error.status === 409)) throw error;
      }
    } else if (
      ![
        "SESSION_STATUS_CREATING",
        "SESSION_STATUS_PROVISIONING",
        "SESSION_STATUS_RESUMING",
        "SESSION_STATUS_PENDING",
        "SESSION_STATUS_PAUSING",
        "SESSION_STATUS_STARTING",
        "SESSION_STATUS_UPDATING",
        "SESSION_STATUS_ATTACHING",
      ].includes(state)
    ) {
      throw new Error("Managed computer unavailable");
    }
    await wait(Math.min(1200, 150 * (i + 1)), undefined, { signal });
  }
}

type Envelope = {
  timestamp?: string;
  event_id: string;
  run_id: string;
  session_id: string;
  type: string;
  data: Record<string, unknown>;
};

function projectRetryReason(data: Envelope["data"]): ManagedProjectRetryReason | undefined {
  const message = typeof data.message === "string" ? data.message : "";
  if (data.code === 429 || (/\b429\b/.test(message) && /rate limit/i.test(message))) return "native_rate_limit";
  // Harness reports these upstream OpenCode failures with a generic code.
  // A bare HTTP number or a guest shell/tool error is not an inference receipt.
  if (
    !/\bopencode\b/i.test(message) ||
    !/\bmodel\b/i.test(message) ||
    !/\bprovider\b/i.test(message) ||
    !/\b(?:stream|connection)\b/i.test(message) ||
    /\b(?:shell|commands?|subprocess|tool (?:call|execution|result))\b/i.test(message)
  )
    return;
  const statuses = new Set(message.match(/\b50[234]\b/g));
  if (statuses.size !== 1) return;
  if (statuses.has("502") && /\bbad gateway\b/i.test(message)) return "native_upstream_http_502";
  if (statuses.has("503") && /\bunavailable\b/i.test(message)) return "native_upstream_http_503";
  if (statuses.has("504") && /\bgateway time(?:out|d out)\b/i.test(message)) return "native_upstream_http_504";
}

async function* events(res: Response, received?: () => void): AsyncGenerator<Envelope> {
  if (!res.body || !res.headers.get("content-type")?.includes("text/event-stream"))
    throw new Error("Invalid managed event stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let line = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      received?.();
      line += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = line.indexOf("\n")) >= 0) {
        const field = line.slice(0, newline).trimEnd();
        line = line.slice(newline + 1);
        if (field.length > 1_000_000) throw new Error("Oversized managed event");
        if (field.startsWith("data:")) yield JSON.parse(field.slice(5));
      }
      if (line.length > 1_000_000) throw new Error("Oversized managed event");
    }
  } finally {
    void reader
      .cancel()
      .catch(() => {})
      .finally(() => reader.releaseLock());
  }
}

// /input has no client idempotency key. Only adopt a provider-generated
// receipt when this computer's exclusive pending step and replay agree.
export async function recoverManagedReceipt(
  remote: string,
  cursor: string | null,
  prompt: string,
  signal: AbortSignal,
) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const after = cursor ?? firstCursor;
  const url = "/sessions/" + remote + "/events?replay_only=true&replay_from=" + after;
  const res = await request(url, { headers: { Accept: "text/event-stream" } }, stop);
  let candidate: string | null = null;
  for await (const event of events(res)) {
    if (
      event.session_id !== remote ||
      !ulid.test(event.event_id) ||
      event.event_id <= after ||
      event.type !== "run.started" ||
      event.data.agent !== prompt
    )
      continue;
    if (!uuid.test(event.run_id) || (candidate && candidate !== event.run_id))
      throw new Error("Ambiguous managed run receipt");
    candidate = event.run_id;
  }
  return candidate;
}

export class ManagedReply {
  text = "";
  cursor: string;
  started = false;
  verifiedModel = false;
  complete = false;
  nativeMs?: number;
  providerClockGapMs?: number;
  delivery: "live" | "replay" = "live";
  // A project run can finish with a tool call (for example submit_result) and
  // no closing text. The project loop handles that as an ordinary reply.
  allowEmptyText = false;
  private nativeStart?: number;
  private count = 0;
  private usage?: Record<string, unknown>;
  private models = new Set<string>();

  get actualModel() {
    if (this.model !== projectRoute) return this.model;
    return this.models.size === 1 ? this.models.values().next().value : undefined;
  }
  private progress = new Set<string>();
  private activity?: ProjectActivity;
  private activeTools = new Map<string, ProjectActivity>();
  lastTextAt = performance.now();

  constructor(
    readonly session: string,
    readonly run: string,
    readonly model: string,
    private readonly initialCursor?: string | null,
    private readonly onUsage?: (usage: Record<string, unknown>, model?: string) => void,
    private readonly onProgress?: (phase: string) => void,
    private readonly onActivity?: (activity: ProjectActivity) => void,
  ) {
    this.cursor = initialCursor ?? firstCursor;
  }

  private report(phase: string) {
    if (this.progress.has(phase)) return;
    this.progress.add(phase);
    this.onProgress?.(phase);
  }
  private reportActivity(activity: ProjectActivity) {
    if (!this.onActivity || this.activity === activity) return;
    this.activity = activity;
    this.onActivity(activity);
  }
  // Each HTTP reader owns an independent, ordered transcript. A rescue starts
  // at the exact state of the verified cursor. Its partial text and usage never
  // mix with overlapping frames that arrive on the still-open live reader.
  checkpoint() {
    const next = new ManagedReply(this.session, this.run, this.model, this.cursor);
    next.allowEmptyText = this.allowEmptyText;
    next.text = this.text;
    next.started = this.started;
    next.nativeStart = this.nativeStart;
    next.verifiedModel = this.verifiedModel;
    next.models = new Set(this.models);
    next.count = this.count;
    next.progress = new Set(this.progress);
    return next;
  }

  replayFromStart() {
    const next = new ManagedReply(this.session, this.run, this.model, this.initialCursor);
    next.allowEmptyText = this.allowEmptyText;
    return next;
  }

  useVerifiedReplay(next: ManagedReply) {
    if (this.complete) return;
    if (!next.complete || next.session !== this.session || next.run !== this.run || next.model !== this.model)
      throw new Error("Invalid managed replay");
    this.text = next.text;
    this.cursor = this.cursor > next.cursor ? this.cursor : next.cursor;
    this.verifiedModel = true;
    this.models = new Set(next.models);
    this.usage = next.usage;
    this.started = true;
    this.nativeMs = next.nativeMs;
    this.providerClockGapMs = next.providerClockGapMs;
    this.delivery = "replay";
    for (const phase of next.progress) this.report(phase);
    this.complete = true;
    if (this.usage) this.onUsage?.(this.usage, this.actualModel);
  }

  accept(event: Envelope) {
    if (
      this.complete ||
      event.session_id !== this.session ||
      !ulid.test(event.event_id) ||
      event.event_id <= this.cursor
    )
      return false;
    // Control frames and other runs cannot move this run's replay checkpoint.
    if (event.run_id !== this.run) return false;
    this.cursor = event.event_id;
    if (++this.count > 50_000) throw new Error("Managed run exceeded event limit");
    const data = event.data;
    if (event.type === "run.started") {
      this.started = true;
      this.report("native_started");
      this.reportActivity("starting");
      if (event.timestamp) this.nativeStart = Date.parse(event.timestamp);
    }
    if (event.type === "run.tool_call_started") {
      this.report("native_tool_started");
      if (this.onActivity) {
        const activity = projectToolActivity(data.name);
        if (typeof data.tool_call_id === "string") this.activeTools.set(data.tool_call_id, activity);
        this.reportActivity(activity);
      }
      this.text = "";
    }
    if (
      event.type === "run.tool_call_completed" &&
      typeof data.tool_call_id === "string" &&
      this.activeTools.delete(data.tool_call_id)
    ) {
      this.reportActivity([...this.activeTools.values()].at(-1) ?? "next_step");
    }
    if (event.type === "run.token_delta" && data.is_reasoning === true && data.text) {
      this.report("native_reasoning");
      if (!this.activeTools.size) this.reportActivity("thinking");
    }
    if (event.type === "run.token_delta" && data.is_reasoning === false && typeof data.text === "string") {
      this.text += data.text;
      if (data.text) {
        this.lastTextAt = performance.now();
        this.report("native_text");
        if (!this.activeTools.size) this.reportActivity("drafting");
      }
      if (this.text.length > 128 * 1024) throw new Error("Managed reply exceeded limit");
    }
    if (event.type === "run.usage_recorded" && typeof data.model_id === "string") {
      const served = data.model_id.replace(/^(?:openai|oah-inference)\//, "");
      if (served !== this.model && !(this.model === projectRoute && routedModels.has(served)))
        throw new Error("Unexpected managed model");
      if (served !== projectRoute) this.models.add(served);
      this.verifiedModel = true;
      this.report("native_model_verified");
    }
    if (["run.failed", "run.cancelled", "run.canceled", "run.human_input_requested"].includes(event.type)) {
      const retryReason = event.type === "run.failed" ? projectRetryReason(data) : undefined;
      throw new ManagedTerminalEvent(event.type, event.event_id, retryReason);
    }
    if (event.type !== "run.completed") return false;
    // Harness totals split uncached and cache-read input. Intermediate cache
    // updates can repeat across tool calls, sometimes without a step ID.
    const input = data.total_tokens_in,
      output = data.total_tokens_out;
    const cached = data.total_cache_read_input_tokens ?? 0;
    if (
      this.verifiedModel &&
      [input, output, cached].every((x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0)
    ) {
      this.usage = {
        input_tokens: Number(input) + Number(cached),
        output_tokens: output,
        input_tokens_details: {
          cached_tokens: cached,
          cache_write_tokens: data.total_cache_creation_input_tokens ?? 0,
        },
      };
    }
    if (!this.started) throw new IncompleteManagedReply("start");
    if (!this.text.trim() && !this.allowEmptyText) throw new IncompleteManagedReply("text");
    if (!this.verifiedModel) throw new IncompleteManagedReply("model");
    const ended = event.timestamp && Date.parse(event.timestamp);
    if (typeof ended === "number" && Number.isFinite(ended)) {
      if (this.nativeStart && ended >= this.nativeStart) this.nativeMs = ended - this.nativeStart;
      this.providerClockGapMs = Date.now() - ended; // signed because provider and app clocks can differ
    }
    this.complete = true;
    if (this.usage) this.onUsage?.(this.usage, this.actualModel);
    return true;
  }
}

export class ManagedTerminalEvent extends Error {
  constructor(
    readonly event: string,
    readonly cursor: string,
    readonly retryReason?: ManagedProjectRetryReason,
  ) {
    super("Managed run did not complete");
  }
}

export class IncompleteManagedReply extends Error {
  constructor(readonly missing: "start" | "text" | "model") {
    super("Incomplete managed reply");
  }
}

// A live attach replays the retained suffix after the cursor, then follows new
// events. Begin the GET alongside /input. Fetch backpressure buffers the body
// until the database has accepted the run receipt and we know which run to read.
type ReadMetrics = {
  lane: "live" | "replay";
  outcome: "closed" | "completed" | "cancelled" | "idle" | "error";
  headersMs?: number;
  firstChunkMs?: number;
  firstRunMs?: number;
  textChunkMs?: number;
  textProcessedMs?: number;
  completedChunkMs?: number;
  textSourceEpochMs?: number;
  completedSourceEpochMs?: number;
  frames: number;
  otherFrames: number;
  terminal?: string;
  elapsedMs: number;
};
type TraceRead = (metrics: ReadMetrics) => void;

async function readEvents(
  reply: ManagedReply,
  client: string,
  signal: AbortSignal,
  idleMs: number,
  replay: boolean,
  trace?: TraceRead,
) {
  const { session: remote, cursor } = reply;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const metrics: ReadMetrics = {
    lane: replay ? "replay" : "live",
    outcome: "closed",
    frames: 0,
    otherFrames: 0,
    elapsedMs: 0,
  };
  const timer = setTimeout(() => stop.abort(), idleMs);
  const path = "/sessions/" + remote + "/events" + (replay ? "?replay_only=true&replay_from=" + cursor : "");
  let chunkMs = 0;
  try {
    signal.throwIfAborted();
    const res = await request(
      path,
      {
        headers: {
          Accept: "text/event-stream",
          "Accept-Encoding": "identity",
          "Last-Event-ID": cursor,
          "X-Device-UUID": client,
        },
      },
      active,
      undefined,
      true,
    );
    metrics.headersMs = elapsed();
    for await (const event of events(res, () => {
      chunkMs = elapsed();
      metrics.firstChunkMs ??= chunkMs;
    })) {
      signal.throwIfAborted();
      metrics.frames++;
      const matching = event.session_id === reply.session && event.run_id === reply.run;
      if (matching) {
        metrics.firstRunMs ??= elapsed();
        if (!replay) timer.refresh();
        if (event.type === "run.token_delta" && event.data.is_reasoning === false && event.data.text) {
          if (metrics.textChunkMs === undefined && event.timestamp) {
            const stamp = Date.parse(event.timestamp);
            if (Number.isFinite(stamp)) metrics.textSourceEpochMs = stamp;
          }
          metrics.textChunkMs ??= chunkMs;
          metrics.textProcessedMs ??= elapsed();
        }
      } else metrics.otherFrames++;
      if (reply.accept(event)) {
        metrics.completedChunkMs = chunkMs;
        const stamp = Date.parse(event.timestamp ?? "");
        if (Number.isFinite(stamp)) metrics.completedSourceEpochMs = stamp;
        metrics.outcome = "completed";
        return true;
      }
    }
  } catch (error) {
    if (error instanceof ManagedTerminalEvent) metrics.terminal = error.retryReason ?? error.event;
    if (error instanceof IncompleteManagedReply) metrics.terminal = "incomplete_reply_missing_" + error.missing;
    if (signal.aborted) {
      metrics.outcome = "cancelled";
      throw error;
    }
    if (!stop.signal.aborted || !(error instanceof Error && error.name === "AbortError")) {
      metrics.outcome = "error";
      throw error;
    }
    metrics.outcome = "idle";
  } finally {
    clearTimeout(timer);
    metrics.elapsedMs = elapsed();
    trace?.(metrics);
  }
  return false;
}

function transientReadError(error: unknown) {
  return (
    error instanceof TypeError ||
    error instanceof ManagedEventAuthorizationError ||
    (error instanceof ProviderError && (error.status === 429 || error.status >= 500 || error.status === 401))
  );
}

export async function readManagedReply(
  reply: ManagedReply,
  signal: AbortSignal,
  idleMs = 2500,
  rescueMs?: number,
  trace?: TraceRead,
) {
  const client = randomUUID();
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  let candidate: ManagedReply | undefined;

  async function verifyProjectCompletion(incomplete: IncompleteManagedReply) {
    // A live reconnect can deliver completion without its start. Give the
    // independent stored transcript a bounded chance to verify the same run.
    const budget = AbortSignal.timeout(4500);
    const verify = AbortSignal.any([active, budget]);
    const receipt =
      candidate?.started && candidate.cursor < reply.cursor ? candidate.checkpoint() : reply.replayFromStart();
    let connectionError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      connectionError = undefined;
      try {
        if (await readEvents(receipt, client, verify, 4500, true, trace)) return receipt;
      } catch (error) {
        if (error instanceof ManagedTerminalEvent) throw error;
        active.throwIfAborted();
        if (budget.aborted || error instanceof IncompleteManagedReply) break;
        if (!transientReadError(error)) throw error;
        connectionError = error;
      }
      if (!attempt) await wait(200, undefined, { signal: verify }).catch(() => active.throwIfAborted());
      if (verify.aborted) break;
    }
    throw connectionError ?? incomplete;
  }

  const live = (async () => {
    let replay = false;
    let failures = 0;
    // A project run has no per-run timer. During long silence, confirm the
    // session still exists so a removed computer ends the read promptly.
    let progressCursor = reply.cursor;
    let progressAt = performance.now();
    let probedAt = progressAt;
    while (!reply.complete) {
      active.throwIfAborted();
      if (reply.cursor !== progressCursor) {
        progressCursor = reply.cursor;
        progressAt = performance.now();
      }
      if (performance.now() - Math.max(progressAt, probedAt) >= 60_000) {
        probedAt = performance.now();
        const status = await providerJson("/sessions/" + reply.session, "GET", undefined, active).then(
          (data) => (data.session ?? data).status as string,
          () => undefined,
        );
        if (status === "SESSION_STATUS_DESTROYED" || status === "SESSION_STATUS_FAILED")
          throw new MissingManagedComputer("Managed computer was removed");
      }
      try {
        if (await readEvents(reply, client, active, idleMs, replay, trace)) {
          if (replay) reply.delivery = "replay";
          return reply;
        }
        failures = 0;
      } catch (error) {
        if (error instanceof IncompleteManagedReply) return verifyProjectCompletion(error);
        if (!transientReadError(error)) throw error;
        if (++failures >= 5) throw error;
      }
      // Alternate modes only when there is no independent replay reader.
      if (!rescueMs) replay = !replay;
      await wait(100 * (failures + 1), undefined, { signal: active });
    }
    return reply;
  })();

  async function rescue(interval: number) {
    let lastAttempt = performance.now();
    let spacing = interval;
    while (!reply.complete) {
      const quietFor = performance.now() - Math.max(reply.lastTextAt, lastAttempt);
      if (quietFor < spacing) {
        await wait(Math.ceil(spacing - quietFor), undefined, { signal: active });
        continue;
      }
      lastAttempt = performance.now();
      // Stay available for a late stall through the caller's turn deadline.
      // A project transcript is replayed from its start, so space those reads out.
      spacing = Math.min(spacing * 2, 60_000);
      // Start the independent project replay at the persisted input cursor.
      // Advancing it to live's in-memory cursor can hide a missing terminal frame.
      candidate ??= reply.replayFromStart();
      try {
        if (await readEvents(candidate, client, active, Math.max(2 * interval, 1200), true, trace))
          return candidate;
      } catch (error) {
        if (error instanceof ManagedTerminalEvent) throw error;
        active.throwIfAborted();
        if (error instanceof IncompleteManagedReply) {
          candidate = undefined;
          return live;
        }
        // An unavailable optional HTTP lane must not cancel a healthy attach.
        // Identity/model/terminal validation errors still fail the whole run.
        if (error instanceof ProviderError && !transientReadError(error)) return live;
        if (!transientReadError(error)) throw error;
      }
    }
    return live;
  }

  try {
    const winner = await (rescueMs ? Promise.race([live, rescue(rescueMs)]) : live);
    signal.throwIfAborted();
    if (winner !== reply) reply.useVerifiedReplay(winner);
    return reply.text;
  } finally {
    stop.abort();
  }
}

export async function readProjectReply(reply: ManagedReply, signal: AbortSignal, trace?: TraceRead) {
  try {
    return await readManagedReply(reply, signal, 20_000, 5000, trace);
  } catch (error) {
    if (error instanceof ManagedTerminalEvent) throw error;
    if (signal.aborted) {
      if (signal.reason instanceof Error && signal.reason.name === "TimeoutError")
        throw new ManagedProjectConnectionPending("event_timeout");
      throw signal.reason;
    }
    if (
      error instanceof ManagedEventAuthorizationError ||
      (error instanceof ProviderError && error.status === 401)
    )
      throw new ManagedProjectConnectionPending("event_auth");
    if (transientReadError(error)) throw new ManagedProjectConnectionPending("event_transport");
    throw error;
  }
}
