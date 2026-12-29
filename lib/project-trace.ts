import { AsyncLocalStorage } from "node:async_hooks";

type Context = { turnId: string; attempt?: number; persist?: (entry: object) => void };
const trace = new AsyncLocalStorage<Context>();
export function withProjectTrace<T>(context: Context, work: () => Promise<T>) {
  return trace.run(context, work);
}

// Pass only application-defined labels, opaque IDs and numeric measurements.
const persisted = new Set([
  "job_claimed",
  "job_waiting",
  "managed_computer_bound",
  "sandbox_ready",
  "managed_project_accepted",
  "managed_project_resumed",
  "managed_project_progress",
  "managed_project_result",
  "managed_project_error",
  "harness_error",
  "managed_project_retry",
  "project_run_superseded",
  "file_transfer_retry",
  "artifact_checked",
  "review",
  "review_retry",
  "review_deferred",
  "review_exhausted",
  "inference_error",
  "draft_saved",
  "draft_waiting_for_game_files",
  "draft_unavailable",
  "job_error",
  "published",
]);

function harnessOperation(path: string, method?: string) {
  const endpoint = path.split("?", 1)[0];
  if (endpoint.startsWith("/configs/")) return "config";
  if (endpoint === "/sessions" && method === "POST") return "create";
  if (method === "PATCH") return "update";
  if (method === "DELETE") return "delete";
  const actions = ["input", "cancel", "events", "resume", "upload", "download", "exec"];
  return actions.find((name) => endpoint.endsWith("/" + name)) ?? "lookup";
}

// A failed session API request can become a reconnect or a file retry. Record
// it before that conversion. Never copy a URL, a file path or a session name.
export function harnessHttpError(
  path: string,
  method: string | undefined,
  status: number,
  reason?: "session_quota_exceeded",
) {
  // A missing session during cleanup and a duplicate name are expected.
  if (status === 409 && !reason) return;
  const operation = harnessOperation(path, method);
  if (status === 404 && (operation === "delete" || operation === "lookup")) return;
  projectEvent("harness_error", {
    stage: "harness",
    provider: "digitalocean",
    credentialRoute: process.env.SAMMY_WORKSPACE_AUTH === "oauth" ? "workspace_oauth" : "SAMMY_WORKSPACE_TOKEN",
    tool: operation,
    status,
    reason,
  });
}

export function projectEvent(
  event: string,
  fields: {
    turnId?: string;
    parentId?: string;
    requestId?: string;
    step?: number;
    tool?: string;
    reason?: string;
    stage?: "project_helper" | "project_review" | "visual_review" | "harness";
    provider?: "openai" | "digitalocean";
    credentialRoute?:
      | "OPENAI_API_KEY"
      | "DO_INFERENCE_API_KEY"
      | "helper_config"
      | "SAMMY_WORKSPACE_TOKEN"
      | "workspace_oauth";
    model?: string;
    providerId?: string;
    elapsedMs?: number;
    nativeMs?: number;
    providerClockGapMs?: number;
    code?: number;
    status?: number;
    retry?: boolean;
    hasFile?: boolean;
    count?: number;
    runId?: string;
    // Only numeric request and token counters from the reviewer.
    rateLimit?: Record<string, string>;
  } = {},
) {
  const { persist, ...context } = trace.getStore() ?? {};
  const revision = process.env.SAMMY_RELEASE_REVISION ?? process.env.SOURCE_COMMIT;
  const entry = {
    at: new Date().toISOString(),
    ...context,
    event,
    revision: revision && /^[a-f0-9]{7,40}$/i.test(revision) ? revision : undefined,
    ...fields,
  };
  console.info(JSON.stringify({ source: "sammy_project", ...entry }));
  if (persisted.has(event)) persist?.(entry);
}
