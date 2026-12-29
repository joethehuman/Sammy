import { lockProjectLease, ProjectRunStopped, ProjectWorkerDetached } from "./project-worker-lease";
import { createHash } from "node:crypto";
import { issueProjectToolToken } from "./project-tool-token";
import { projectEvent } from "./project-trace";
import type { ProjectActivity } from "./project-activity";
import { setTimeout as sleep } from "node:timers/promises";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { recordProviderUsage } from "./usage-meter";
import { senderToken } from "./harness-sender";
import { setProfileScope } from "./db-scope";
import { configForModel, expectedManagedModel } from "./managed-config";
import { householdModel, inferenceRoute } from "./household-models";
import { startWorkerLoop } from "./worker-loop";
import { liveTurn, type Scope } from "./family-context";
import {
  removeManagedSession,
  managedStatus,
  HarnessCapacityError,
  IncompleteManagedReply,
  ManagedProjectConnectionPending,
  ManagedProjectRetryPending,
  type ManagedProjectRetryReason,
  ManagedReply,
  ManagedTerminalEvent,
  MissingManagedComputer,
  type ManagedRole,
  providerJson,
  ProviderError,
  provisionManaged,
  readProjectReply,
  readyManaged,
  recoverManagedReceipt,
  uuid,
  verifiedModel,
  configureProjectTools,
} from "./managed-provider";

type Binding = {
  id: string;
  profile_id: string;
  config_id: string;
  remote_id: string | null;
  event_cursor: string | null;
};
type Run = {
  state: "sending" | "running" | "complete" | "failed";
  run_id: string | null;
  prompt_hash: string;
  reply: string | null;
  binding_id: string;
  event_cursor: string | null;
  retry_after_seconds?: number | null;
  retry_reason?: ManagedProjectRetryReason | null;
};
type Computer = {
  id: string;
  remote: string;
  model: string;
  provider: "openai" | "digitalocean";
  config: string;
};
export class ManagedProjectInterrupted extends Error {
  constructor() {
    super("Managed project step was interrupted");
  }
}

async function configured(client: PoolClient, profile: string, turnId: string) {
  const model = await householdModel(profile, "project", client, turnId);
  const config = configForModel("project", model);
  if (!config) throw new Error("The household model has no managed configuration.");
  return config;
}

function deadline(signal?: AbortSignal, ms = 45_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const recentlyReady = new Map<string, number>();
const waking = new Map<string, Promise<void>>();
async function waitForComputer(id: string, remote: string, config: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let ready = waking.get(remote);
  if (!ready) {
    ready = readyManaged(id, remote, config, AbortSignal.timeout(120_000)).finally(() => waking.delete(remote));
    waking.set(remote, ready);
  }
  // Concurrent waiters share one resume. A lost worker must not cancel another waiter.
  let rejectWait: ((reason: unknown) => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    rejectWait = reject;
  });
  const abort = () => rejectWait?.(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([ready, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function ensureComputer(scope: Scope, binding: Binding, signal: AbortSignal): Promise<Computer> {
  const { id, profile_id: profile, config_id: config } = binding;
  const expected = expectedManagedModel("project", config);
  if (!expected) throw new Error("Unexpected managed model configuration");
  const model = await verifiedModel(config, "project", signal, expected);
  const { provider } = inferenceRoute(expected);
  let remote = binding.remote_id;
  if (!remote) {
    // Lock only for remote ID allocation. Erasure waits for the allocation
    // receipt before putting the computer in the cleanup queue. Fetch OAuth
    // outside the transaction so simultaneous boots cannot exhaust the pool.
    let credential = await senderToken(undefined, "workspace");
    for (let attempt = 0; ; attempt++) {
      try {
        remote = await transaction(async (client) => {
          await setProfileScope(client, profile);
          await lockProjectLease(client, scope);
          const held = await client.query<Binding>("SELECT * FROM managed_sessions WHERE id=$1 FOR UPDATE", [
            id,
          ]);
          if (!held.rowCount) throw new Error("Managed computer scope expired");
          if (held.rows[0].remote_id) return held.rows[0].remote_id;
          signal.throwIfAborted();
          const allocated = await provisionManaged(id, config, signal, credential);
          await client.query("UPDATE managed_sessions SET remote_id=$2 WHERE id=$1", [id, allocated]);
          return allocated;
        });
        break;
      } catch (error) {
        if (attempt || !(error instanceof ProviderError && error.status === 401)) throw error;
        credential = await senderToken(credential, "workspace");
      }
    }
  }
  if ((recentlyReady.get(remote) ?? 0) < Date.now()) {
    try {
      await waitForComputer(id, remote, config, signal);
    } catch (error) {
      if (error instanceof MissingManagedComputer || (error instanceof ProviderError && error.status === 404)) {
        await retire(scope, id);
        throw new MissingManagedComputer("Managed computer was removed");
      }
      throw error;
    }
    if (recentlyReady.size >= 100) recentlyReady.clear();
    recentlyReady.set(remote, Date.now() + 10_000);
  }
  return { id, remote, model, provider, config };
}

async function allowedTurn(client: PoolClient, scope: Scope) {
  const turn = await liveTurn(client, scope);
  await lockProjectLease(client, scope);
  if (!turn?.allow_workspace || !turn.workspace_turn || turn.conversation_mode !== "managed")
    throw new ProjectRunStopped();
  return turn;
}

async function computerFor(scope: Scope, signal: AbortSignal, expectedRemote?: string) {
  const binding = await transaction(async (client) => {
    const turn = await allowedTurn(client, scope);
    // One project owns its computer, model and event cursor through retries
    // and steering. A missing configuration must not replace an accepted run.
    const existing = async () =>
      (
        await client.query<Binding>(
          `SELECT * FROM managed_sessions WHERE profile_id=$1 AND slot=$2 AND project_turn_id=$2
        AND context_revision=$3 AND conversation_id=$4`,
          [scope.profileId, scope.id, turn.context_revision, turn.conversation_id],
        )
      ).rows[0];
    const current = await existing();
    if (current) return current;
    if (expectedRemote) throw new Error("Managed project computer changed");
    const config = await configured(client, scope.profileId, scope.id);
    await client.query(
      `INSERT INTO managed_sessions(profile_id,conversation_id,project_turn_id,slot,context_revision,config_id)
       VALUES ($1,$2,$3,$3,$4,$5) ON CONFLICT(profile_id,slot) DO NOTHING`,
      [scope.profileId, turn.conversation_id, scope.id, turn.context_revision, config],
    );
    const created = await existing();
    if (!created) throw new Error("Managed project computer changed");
    return created;
  });
  if (expectedRemote && binding.remote_id !== expectedRemote)
    throw new Error("Managed project computer changed");
  try {
    return await ensureComputer(scope, binding, signal);
  } catch (error) {
    if (expectedRemote) {
      const pending =
        error instanceof ProviderError && error.status === 401
          ? "event_auth"
          : error instanceof TypeError ||
              (error instanceof ProviderError && (error.status === 429 || error.status >= 500))
            ? "event_transport"
            : error instanceof Error && error.name === "TimeoutError"
              ? "event_timeout"
              : undefined;
      if (
        pending &&
        (await transaction(async (client) => {
          await allowedTurn(client, scope);
          const active = await client.query(
            `SELECT 1 FROM managed_runs r JOIN managed_sessions s ON s.id=r.binding_id
          WHERE r.turn_id=$1 AND s.id=$2 AND s.remote_id=$3 AND r.state='running' AND r.run_id IS NOT NULL`,
            [scope.id, binding.id, expectedRemote],
          );
          return Boolean(active.rowCount);
        }))
      )
        throw new ManagedProjectConnectionPending(pending);
    }
    throw error;
  }
}

async function openComputer(scope: Scope, signal: AbortSignal, expectedRemote?: string) {
  const started = performance.now();
  try {
    const computer = await computerFor(scope, signal, expectedRemote);
    await transaction(async (client) => {
      await allowedTurn(client, scope);
      if (!(await client.query("SELECT id FROM managed_sessions WHERE id=$1", [computer.id])).rowCount)
        throw new Error("Expired managed session");
    });
    projectEvent("managed_computer_bound", {
      model: computer.model,
      elapsedMs: Math.round(performance.now() - started),
    });
    return computer;
  } catch (error) {
    projectEvent("managed_project_error", {
      tool: "computer",
      reason: managedFailureReason(error),
      elapsedMs: Math.round(performance.now() - started),
    });
    throw error;
  }
}

// Provisioning, readiness and the one-time tool secret update share this budget.
// A cold Harness session is usually ready in seconds; the margin absorbs a slow boot.
const projectOpenMs = 150_000;

export async function openProjectComputer(scope: Scope, signal?: AbortSignal, expectedRemote?: string) {
  const limit = deadline(signal, projectOpenMs);
  const computer = await openComputer(scope, limit, expectedRemote);
  const token = issueProjectToolToken({
    profileId: scope.profileId,
    turnId: scope.id,
    sessionId: computer.remote,
  });
  const fingerprint = createHash("sha256").update(token).digest("hex");
  const installed = await transaction(async (client) => {
    await setProfileScope(client, scope.profileId);
    const binding = await client.query(
      "SELECT project_tool_fingerprint FROM managed_sessions WHERE id=$1 AND remote_id=$2",
      [computer.id, computer.remote],
    );
    if (!binding.rowCount) throw new Error("Expired managed session");
    return binding.rows[0].project_tool_fingerprint === fingerprint;
  });
  if (installed) return computer.remote;
  // The scoped secret update applies without restarting the agent and is
  // idempotent, so it runs outside any transaction. The job lease keeps one
  // worker per project.
  const credential = await senderToken(undefined, "workspace");
  await configureProjectTools(computer.id, computer.remote, computer.config, token, limit, credential);
  await transaction(async (client) => {
    await setProfileScope(client, scope.profileId);
    await lockProjectLease(client, scope);
    const saved = await client.query(
      "UPDATE managed_sessions SET project_tool_fingerprint=$3 WHERE id=$1 AND remote_id=$2",
      [computer.id, computer.remote, fingerprint],
    );
    if (!saved.rowCount) throw new Error("Expired managed session");
  });
  return computer.remote;
}

async function retire(scope: Scope, binding: string) {
  await transaction(async (client) => {
    await setProfileScope(client, scope.profileId);
    await lockProjectLease(client, scope);
    await client.query("DELETE FROM managed_sessions WHERE id=$1", [binding]);
  });
}

async function reserve(scope: Scope, step: string, hash: string, computer: Computer) {
  return transaction(async (client) => {
    await allowedTurn(client, scope);
    const live = await client.query<Binding>("SELECT * FROM managed_sessions WHERE id=$1 FOR UPDATE", [
      computer.id,
    ]);
    if (!live.rowCount) throw new Error("Expired managed session");
    const inserted = await client.query<Run>(
      `INSERT INTO managed_runs(profile_id,turn_id,step,binding_id,prompt_hash,event_cursor)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`,
      [scope.profileId, scope.id, step, computer.id, hash, live.rows[0].event_cursor],
    );
    if (inserted.rowCount) return { owned: true, run: inserted.rows[0] };
    const existing = await client.query<Run>(
      `SELECT *,ceil(extract(epoch from retry_after-clock_timestamp()))::int AS retry_after_seconds
      FROM managed_runs WHERE turn_id=$1 AND step=$2`,
      [scope.id, step],
    );
    const run = existing.rows[0];
    if (run && (run.prompt_hash !== hash || run.binding_id !== computer.id))
      throw new Error("Managed run identity changed");
    const cooled = typeof run?.retry_after_seconds === "number" && run.retry_after_seconds <= 0;
    // Another active step on this computer can only belong to an interrupted
    // predecessor. Clear it under the existing cancellation protocol first.
    const blocker =
      !run || cooled
        ? (
            await client.query<{ step: string; run_id: string | null }>(
              "SELECT step,run_id FROM managed_runs WHERE turn_id=$1 AND binding_id=$2 AND state IN ('sending','running')",
              [scope.id, computer.id],
            )
          ).rows[0]
        : undefined;
    if (run?.state === "failed") {
      if (typeof run.retry_after_seconds === "number") {
        if (run.retry_after_seconds > 0)
          throw new ManagedProjectRetryPending(
            run.retry_reason ?? "native_rate_limit",
            run.retry_after_seconds,
          );
        if (blocker) return { owned: false, run, blocker };
        // A retryable terminal never consumes a model correction or publishes
        // a draft. Reclaim the identical prompt from beyond its failed run.
        const retry = await client.query<Run>(
          `UPDATE managed_runs SET state='sending',run_id=NULL,reply=NULL,
          event_cursor=$4,retry_after=NULL,retry_reason=NULL WHERE turn_id=$1 AND step=$2 AND binding_id=$3 AND state='failed'
          AND retry_after<=clock_timestamp() RETURNING *`,
          [scope.id, step, computer.id, live.rows[0].event_cursor],
        );
        if (!retry.rowCount) throw new Error("Managed retry expired");
        return { owned: true, run: retry.rows[0] };
      }
      throw new ManagedProjectInterrupted();
    }
    return { owned: false, run, blocker };
  });
}

async function updateRun(scope: Scope, step: string, computer: Computer, run: string, reply?: ManagedReply) {
  const written = await transaction(async (client) => {
    await allowedTurn(client, scope);
    const saved = reply
      ? await client.query(
          `UPDATE managed_runs SET reply=$5,state='complete' WHERE turn_id=$1 AND step=$2 AND binding_id=$3
          AND run_id=$4 AND state IN ('running','complete')`,
          [scope.id, step, computer.id, run, reply.text],
        )
      : await client.query(
          `UPDATE managed_runs SET run_id=$4,state='running' WHERE turn_id=$1 AND step=$2 AND binding_id=$3
          AND (state='sending' OR (state='running' AND run_id=$4))`,
          [scope.id, step, computer.id, run],
        );
    if (!saved.rowCount) return false;
    if (reply)
      await client.query(
        `UPDATE managed_sessions SET event_cursor=$2 WHERE id=$1
      AND (event_cursor IS NULL OR event_cursor<$2)`,
        [computer.id, reply.cursor],
      );
    return true;
  }).catch((error) => {
    // An uncertain receipt or completion write is recoverable from Harness.
    if (scope.projectLease && !(error instanceof ProjectWorkerDetached || error instanceof ProjectRunStopped))
      throw new ProjectWorkerDetached({ cause: error });
    throw error;
  });
  if (!written) throw new Error("Managed run expired");
}

async function recordProviderRetry(
  scope: Scope,
  step: string,
  computer: Computer,
  run: string,
  cursor: string,
  reason: ManagedProjectRetryReason,
) {
  const pause =
    reason === "native_rate_limit" ? 45 + Math.round(Math.random() * 15) : 8 + Math.round(Math.random() * 4);
  return transaction(async (client) => {
    await allowedTurn(client, scope);
    const held = await client.query("SELECT id FROM managed_sessions WHERE id=$1 AND remote_id=$2 FOR UPDATE", [
      computer.id,
      computer.remote,
    ]);
    if (!held.rowCount) throw new Error("Expired managed session");
    const saved = await client.query<{ retry_after_seconds: number; retry_reason: ManagedProjectRetryReason }>(
      `UPDATE managed_runs SET state='failed',
      retry_reason=CASE WHEN retry_after IS NULL THEN $6 ELSE coalesce(retry_reason,'native_rate_limit') END,
      retry_after=coalesce(retry_after,now()+make_interval(secs=>$5)) WHERE turn_id=$1 AND step=$2 AND binding_id=$3
      AND run_id=$4 AND state IN ('running','failed')
      RETURNING retry_reason,greatest(1,ceil(extract(epoch from retry_after-clock_timestamp())))::int AS retry_after_seconds`,
      [scope.id, step, computer.id, run, pause, reason],
    );
    if (!saved.rowCount) throw new Error("Managed run expired");
    await client.query(
      `UPDATE managed_sessions SET event_cursor=$2 WHERE id=$1
      AND (event_cursor IS NULL OR event_cursor<$2)`,
      [computer.id, cursor],
    );
    return saved.rows[0];
  });
}

async function stopRun(scope: Scope, step: string, computer: Computer, run: string | null) {
  // No idempotency key is available on /input. A lost acknowledgement must
  // quarantine this computer: a delayed run must never see the next assignment.
  let stopped = false;
  if (run) {
    // A cancel is asynchronous: "acked" means requested, "no_turn" proves the
    // run ended. A kept project computer waits up to 30s for that proof
    // instead of discarding its working files after a second.
    const until = Date.now() + 30_000;
    for (let attempt = 0; ; attempt++) {
      if (scope.projectLease) await transaction((client) => lockProjectLease(client, scope));
      try {
        const result = await providerJson("/sessions/" + computer.remote + "/cancel", "POST", { run_id: run });
        if (result.outcome === "no_turn") {
          stopped = true;
          break;
        }
        if (result.outcome !== "acked" || Date.now() >= until) break;
      } catch {
        break; /* Only an explicit no_turn receipt proves safe reuse. */
      }
      await sleep(Math.min(150 * 2 ** attempt, 3_000));
    }
  }
  if (!stopped) {
    await retire(scope, computer.id);
    return false;
  }
  await transaction(async (client) => {
    await setProfileScope(client, scope.profileId);
    await lockProjectLease(client, scope);
    await client.query(
      `UPDATE managed_runs SET state='failed' WHERE turn_id=$1 AND step=$2 AND binding_id=$3
      AND (run_id IS NULL OR run_id=$4) AND state IN ('running','sending')`,
      [scope.id, step, computer.id, run],
    );
  });
  return true;
}

async function sendManagedInput(
  scope: Scope,
  step: string,
  computer: Computer,
  prompt: string,
  signal: AbortSignal,
) {
  const submit = () =>
    providerJson("/sessions/" + computer.remote + "/input", "POST", { text: prompt }, signal);
  try {
    return await submit();
  } catch (error) {
    // Only an explicit rejection AND a confirmed pause permit another POST.
    // Timeouts, lost acknowledgements, and other conflicts use receipt recovery.
    if (!(error instanceof ProviderError && error.status === 409)) throw error;
    const state = await managedStatus(computer.id, computer.remote, computer.config, signal);
    if (state !== "SESSION_STATUS_PAUSED" && state !== "SESSION_STATUS_RESUMING") throw error;
    recentlyReady.delete(computer.remote);
    await waitForComputer(computer.id, computer.remote, computer.config, signal);
    await transaction(async (client) => {
      await allowedTurn(client, scope);
      const held = await client.query(
        `SELECT 1 FROM managed_runs r JOIN managed_sessions s ON s.id=r.binding_id
        WHERE r.turn_id=$1 AND r.step=$2 AND s.id=$3 AND s.remote_id=$4 AND r.state='sending' AND r.run_id IS NULL`,
        [scope.id, step, computer.id, computer.remote],
      );
      if (!held.rowCount) throw new Error("Managed input ownership changed");
    });
    signal.throwIfAborted();
    return submit();
  }
}

const helperStatus: Record<ManagedProjectRetryReason, number> = {
  native_rate_limit: 429,
  native_upstream_http_502: 502,
  native_upstream_http_503: 503,
  native_upstream_http_504: 504,
};

type ManagedPromptOptions = {
  expectedRemote?: string;
  onActivity?: (activity: ProjectActivity) => void;
};

async function promptOnce(
  scope: Scope,
  step: string,
  prompt: string,
  signal: AbortSignal,
  options?: ManagedPromptOptions,
) {
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(step) || !prompt.trim() || Buffer.byteLength(prompt) > 262_144) {
    throw new Error("Invalid managed input");
  }
  const started = performance.now();
  const hash = createHash("sha256").update(prompt).digest("hex");
  const computer = await computerFor(scope, signal, options?.expectedRemote);
  // Use the verified helper manifest. Both providers use the same slot name
  // on a remote computer, independent of any app-side credentials.
  const helper = {
    stage: "project_helper",
    provider: computer.provider,
    model: computer.model,
    credentialRoute: "helper_config",
  } as const;
  const admissionStart = Date.now();
  for (;;) {
    signal.throwIfAborted();
    const { owned, run, blocker } = await reserve(scope, step, hash, computer);
    if (blocker) {
      projectEvent("project_run_superseded", { turnId: scope.id });
      if (!(await stopRun(scope, blocker.step, computer, blocker.run_id)))
        throw new Error("Unconfirmed managed project run");
      continue;
    }
    if (run?.state === "complete" && run.reply !== null) return run.reply;
    if (!owned && run?.state === "sending" && Date.now() - admissionStart > 15_000) {
      const receipt = await recoverManagedReceipt(computer.remote, run.event_cursor, prompt, signal).catch(
        () => null,
      );
      signal.throwIfAborted();
      if (!receipt) {
        await retire(scope, computer.id);
        throw new Error("Unconfirmed managed input");
      }
      await updateRun(scope, step, computer, receipt);
      continue;
    }
    if (!owned && (!run || run.state === "sending")) {
      await sleep(250, undefined, { signal });
      continue;
    }
    let id = run.run_id;
    const trace: NonNullable<Parameters<typeof readProjectReply>[2]> = (metrics) =>
      projectEvent("managed_event_read", { turnId: scope.id, ...metrics });
    try {
      if (owned) {
        try {
          const result = await sendManagedInput(scope, step, computer, prompt, signal);
          if (!uuid.test(result.run_id)) throw new Error("Managed input has no run receipt");
          id = result.run_id as string;
        } catch (error) {
          signal.throwIfAborted();
          id = await recoverManagedReceipt(computer.remote, run.event_cursor, prompt, signal).catch(() => null);
          signal.throwIfAborted();
          if (!id) throw error;
        }
        await updateRun(scope, step, computer, id);
        projectEvent("managed_project_accepted", {
          turnId: scope.id,
          runId: id,
          ...helper,
          elapsedMs: Math.round(performance.now() - started),
        });
      } else if (id) {
        projectEvent("managed_project_resumed", {
          runId: id,
          ...helper,
          elapsedMs: Math.round(performance.now() - started),
        });
      }
      if (!id) throw new Error("Missing managed run receipt");
      const reply = new ManagedReply(
        computer.remote,
        id,
        computer.model,
        run.event_cursor,
        (usage, model) => {
          recordProviderUsage(scope.profileId, computer.provider, model ?? null, usage, "harness:" + id);
        },
        (phase) =>
          projectEvent("managed_project_progress", {
            runId: id ?? undefined,
            reason: phase,
            model: phase === "native_model_verified" ? (reply.actualModel ?? computer.model) : undefined,
            elapsedMs: Math.round(performance.now() - started),
          }),
        options?.onActivity,
      );
      reply.allowEmptyText = true;
      await readProjectReply(reply, signal, trace);
      projectEvent("managed_project_result", {
        turnId: scope.id,
        reason: reply.delivery,
        runId: id,
        ...helper,
        nativeMs: reply.nativeMs,
        providerClockGapMs: reply.providerClockGapMs,
        elapsedMs: Math.round(performance.now() - started),
      });
      if (recentlyReady.size >= 100) recentlyReady.clear();
      recentlyReady.set(computer.remote, Date.now() + 10_000);
      await updateRun(scope, step, computer, id, reply);
      return reply.text;
    } catch (error) {
      const abortReason = signal.reason;
      if (abortReason instanceof ProjectWorkerDetached) throw abortReason;
      if (error instanceof ProjectWorkerDetached) throw error;
      const stopped = abortReason instanceof ProjectRunStopped || error instanceof ProjectRunStopped;
      const failure =
        !stopped && (error instanceof ManagedTerminalEvent || error instanceof ManagedProjectConnectionPending)
          ? error
          : signal.aborted
            ? signal.reason
            : error;
      if (!stopped)
        projectEvent("managed_project_error", {
          runId: id ?? undefined,
          reason: managedFailureReason(failure),
          ...(failure instanceof ManagedTerminalEvent && {
            ...helper,
            status: failure.retryReason && helperStatus[failure.retryReason],
          }),
          elapsedMs: Math.round(performance.now() - started),
        });
      if (id && !stopped) {
        // The input receipt is already durable when the reader throws this.
        // Leave the same run recoverable by the next worker claim.
        if (failure instanceof ManagedProjectConnectionPending) throw failure;
        if (failure instanceof ManagedTerminalEvent && failure.retryReason) {
          // This authenticated terminal event matched the accepted session and run.
          const { retry_reason, retry_after_seconds } = await recordProviderRetry(
            scope,
            step,
            computer,
            id,
            failure.cursor,
            failure.retryReason,
          );
          projectEvent("managed_project_retry", {
            ...helper,
            reason: retry_reason,
            status: helperStatus[retry_reason],
            runId: id,
            retry: true,
            elapsedMs: retry_after_seconds * 1000,
          });
          throw new ManagedProjectRetryPending(retry_reason, retry_after_seconds);
        }
      }
      // A project computer holds the member's working files. Any failed run,
      // including a non-retryable run.failed, keeps it once the run is proven
      // stopped; the next step continues there with an observation.
      const retryProject = id && !stopped;
      if ((owned || id) && !(error instanceof MissingManagedComputer)) {
        const kept = await stopRun(scope, step, computer, id);
        if (kept && retryProject) throw new ManagedProjectInterrupted();
      }
      throw failure;
    }
  }
}

function managedFailureReason(error: unknown) {
  // Do not put prompts, provider error bodies, or family identifiers in logs.
  const known = [
    "Managed computer unavailable",
    "Managed computer readiness timeout",
    "Managed turn expired",
    "Invalid managed input",
    "Unconfirmed managed input",
    "Incomplete managed reply",
    "Unexpected managed model",
    "Managed event stream disconnected",
    "Managed run did not complete",
    "Managed OpenCode configuration violates the family computer policy.",
  ];
  return error instanceof ManagedTerminalEvent
    ? (error.retryReason ?? error.event)
    : error instanceof ManagedProjectConnectionPending
      ? error.reason
      : error instanceof ManagedProjectRetryPending
        ? error.reason
        : error instanceof ProviderError
          ? error.operation + "_http_" + error.status
          : error instanceof IncompleteManagedReply
            ? "incomplete_reply_missing_" + error.missing
            : error instanceof HarnessCapacityError
              ? "session_quota_exceeded"
              : error instanceof MissingManagedComputer
                ? "missing_computer"
                : error instanceof Error && known.includes(error.message)
                  ? error.message
                  : error instanceof Error && ["AbortError", "TimeoutError", "TypeError"].includes(error.name)
                    ? error.name
                    : "unavailable";
}

// Harness keeps a run going on its own. The project's turn deadline is the only
// limit, so a long native step is never cut off and resubmitted mid-flight.
async function projectRemainingMs(scope: Scope) {
  return transaction(async (client) => {
    await allowedTurn(client, scope);
    const {
      rows: [turn],
    } = await client.query<{ ms: string }>(
      "SELECT greatest(1000,extract(epoch from deadline-clock_timestamp())*1000)::bigint AS ms FROM turns WHERE id=$1",
      [scope.id],
    );
    return Number(turn?.ms ?? 1000);
  });
}

export async function managedPrompt(
  scope: Scope,
  role: ManagedRole,
  step: string,
  prompt: string,
  signal?: AbortSignal,
  options?: ManagedPromptOptions,
) {
  if (role !== "project") throw new Error("A project is required for a managed computer.");
  const time = deadline(signal, await projectRemainingMs(scope));
  try {
    return await promptOnce(scope, step, prompt, time, options);
  } catch (error) {
    if (!signal?.aborted)
      console.warn(
        JSON.stringify({
          source: "sammy_managed",
          role,
          event: "request_failed",
          turnId: scope.id,
          reason: managedFailureReason(error),
        }),
      );
    throw error;
  }
}

let stopManagedCleanup: (() => Promise<void>) | undefined;
export function startManagedCleanup() {
  return (stopManagedCleanup ??= startWorkerLoop(
    async (signal) => {
      for (let i = 0; i < 12 && !signal.aborted; i++) {
        const row = await transaction(async (client) => {
          await client.query("SELECT set_config('sammy.lifecycle','worker',true)");
          if (signal.aborted) return;
          const r = await client.query(`UPDATE managed_session_cleanup SET due=now()+interval '1 minute'
          WHERE id=(SELECT id FROM managed_session_cleanup WHERE due<=now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING id,config_id,remote_id`);
          return r.rows[0];
        });
        if (!row) break;
        try {
          await removeManagedSession(row.id, row.config_id, row.remote_id);
        } catch (error) {
          console.warn(
            JSON.stringify({
              source: "sammy_managed",
              event: "cleanup_retry",
              reason: managedFailureReason(error),
            }),
          );
          continue;
        }
        await transaction(async (client) => {
          await client.query("SELECT set_config('sammy.lifecycle','worker',true)");
          await client.query("DELETE FROM managed_session_cleanup WHERE id=$1", [row.id]);
        });
      }
    },
    10_000,
    "Managed computer cleanup will retry.",
  ));
}
