import {
  projectAttemptsSql,
  readProjectInputs,
  readReviewTables,
  reviewTableByteLimit,
} from "./project-inputs";
import { findAsset, linkProjectRevision } from "./revisable-assets";
import { isGameRom } from "./workspace-files";
import { managedProject } from "./managed-project";
import {
  HarnessCapacityError,
  IncompleteManagedReply,
  ManagedProjectConnectionPending,
  ManagedProjectRetryPending,
  ManagedTerminalEvent,
  ProviderError,
} from "./managed-provider";
import {
  saveProjectDraft,
  storeCheckpoint,
  inheritSourcePermissions,
  previousProjectCheckpoint,
  latestProjectDelivery,
  previousGameCheckpoint,
  latestGameDelivery,
  selectedProjectCheckpoint,
} from "./project-draft";
import { checkpointSources, type CheckpointStatus } from "./project-checkpoint";
import { projectEvent, withProjectTrace } from "./project-trace";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { setProfileScope } from "./db-scope";
import { db, transaction } from "./db";
import { familyContext, liveTurn, ProjectServiceUnavailable, type Turn } from "./family-context";
import { directTurnScope } from "./agent-binding";
import { verifierConfig } from "./managed-config";
import { openSandbox, removeSandbox } from "./workspace-sandbox";
import { googleContinuationId } from "./google-workspace";
import { workspaceDeadlineMessage } from "./chat-history";
import { projectOutcome } from "./project-delivery";
import { postProjectResult, projectRequestContext } from "./project-threads";
import { readNativeProjectResult } from "./native-project-result";
import {
  lockProjectLease,
  ProjectRunStopped,
  ProjectWorkerDetached,
  workspaceWorkerScope as workerScope,
} from "./project-worker-lease";
import {
  runProject,
  SelectedGameUnavailable,
  ProjectReviewExhausted,
  ProjectReviewPending,
  type ProjectResult,
  type ProjectContinuation,
  type WorkspaceFile,
} from "./workspace-task";

type Job = {
  continuation: ProjectContinuation | null;
  turn_id: string;
  profile_id: string;
  config_id: string | null;
  computer_requested: boolean;
  phase: string;
  attempts: number;
};

type ClaimedJob = Job & { lease: string };
function workerProjectScope(job: ClaimedJob) {
  return {
    id: job.turn_id,
    profileId: job.profile_id,
    sessionId: directTurnScope(job.profile_id),
    projectLease: job.lease,
  };
}

async function doJob(job: ClaimedJob, detached: () => boolean) {
  const scope = workerProjectScope(job);
  const withLiveJob = <T>(read: (client: PoolClient, turn: Turn) => Promise<T>) =>
    transaction(async (client) => {
      if (detached()) throw new ProjectWorkerDetached();
      const turn = await liveTurn(client, scope);
      await lockProjectLease(client, scope);
      if (!turn?.allow_workspace || turn.conversation_mode !== "managed") throw new ProjectRunStopped();
      return read(client, turn);
    }).catch((error) => {
      if (error instanceof ProjectRunStopped || error instanceof ProjectWorkerDetached) throw error;
      throw new ProjectWorkerDetached({ cause: error });
    });
  const checkLive = () => withLiveJob(async () => {});
  const phase = (message: string) =>
    transaction(async (client) => {
      if (!(await liveTurn(client, scope))) throw new ProjectRunStopped();
      await lockProjectLease(client, scope);
      await client.query("UPDATE turns SET project_phase=$2,project_progress_at=now() WHERE id=$1", [
        scope.id,
        message,
      ]);
    });
  const input = await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    if (!turn?.allow_workspace || turn.conversation_mode !== "managed") return;
    // A replacement worker must agree with the original verifier as well
    // as the helper. Preserve the job while the operator restores its config.
    if (job.config_id !== verifierConfig()) throw new ProjectServiceUnavailable();
    const assetScope = { ...scope, revision: turn.context_revision, selectedRef: turn.asset_ref };
    const selectedAsset = turn.asset_ref ? await findAsset(client, assetScope, turn.asset_ref) : undefined;
    if (turn.asset_ref && !selectedAsset) throw new Error("The selected original file is unavailable.");
    const sourceTurn =
      turn.asset_root && selectedAsset?.threadId === turn.conversation_id
        ? selectedAsset.deliveryTurn
        : undefined;
    const previous = sourceTurn
      ? await selectedProjectCheckpoint(
          client,
          scope.profileId,
          turn.conversation_id,
          sourceTurn,
          turn,
          scope.id,
        )
      : (
          await client.query<{
            id: string;
            project_checkpoint_status: CheckpointStatus | null;
            project_game_draft: boolean;
          }>(turn.requested_output === "gbc" ? previousGameCheckpoint : previousProjectCheckpoint, [
            scope.profileId,
            turn.conversation_id,
            turn.context_revision,
            turn.allow_web,
            turn.allow_images,
            scope.id,
          ])
        ).rows[0];
    if (turn.asset_root && selectedAsset?.kind === "game" && (!sourceTurn || !previous))
      throw new SelectedGameUnavailable();
    const delivery = turn.asset_root
      ? undefined
      : (
          await client.query<{
            id: string;
            project_checkpoint_status: CheckpointStatus | null;
            newer_than_sources: boolean;
          }>(turn.requested_output === "gbc" ? latestGameDelivery : latestProjectDelivery, [
            scope.profileId,
            turn.conversation_id,
            turn.context_revision,
            scope.id,
            previous?.id ?? null,
          ])
        ).rows[0];
    const inputs = await readProjectInputs(client, scope, turn, delivery?.id ?? null);
    if (inputs.some((file) => file.requires_images)) {
      // An optional attachment from project history may only become an
      // input here. Register it before releasing the profile lock.
      await lockProjectLease(client, scope);
      await client.query("UPDATE turns SET checkpoint_images=true WHERE id=$1", [scope.id]);
    }
    const files = inputs.map(({ name, content, bound, source }) => ({ name, content, bound, source }));
    const requestContext = turn.origin_turn_id
      ? await projectRequestContext(client, scope.profileId, turn.origin_turn_id, true)
      : undefined;
    const context = await familyContext(client, scope, turn);
    return {
      selectedAsset,
      revisingAsset: Boolean(turn.asset_root),
      question: turn.project_brief ?? turn.question,
      parentId: turn.origin_turn_id,
      previous,
      delivery,
      allowImages: turn.allow_images,
      chatTools: context.chatTools,
      context,
      web: turn.allow_web,
      requestedOutput: turn.requested_output,
      files,
      history: {
        ...(turn.project_brief && { memberRequest: turn.question }),
        localDate: turn.local_date,
        // Use the same approved history as the conversation. The current
        // request belongs in the assignment, never as a prior exchange.
        projectConversation: context.history.slice(-4).map(({ question, answer }) => ({ question, answer })),
        ...(selectedAsset && {
          selectedAsset: {
            ref: selectedAsset.ref,
            title: selectedAsset.title,
            kind: selectedAsset.kind,
            instruction: turn.asset_root
              ? "Work from the exact selected delivery and its matching editable checkpoint when supplied. Ask for missing editable source if the change needs it. Preserve the parts the member did not ask to change."
              : "Use the selected original file supplied among the current inputs.",
          },
        }),
        ...(context.projectContext && {
          projectContext: context.projectContext,
          continuationInstruction: turn.asset_root
            ? "Continue from the selected delivery. Use conversation history for requirements that apply to that version."
            : "Continue from the restored files and latest reviewed result. Apply the current request and preserve earlier requirements that still apply.",
        }),
        requestContext,
        research: turn.allow_web ? turn.tool_sources : [],
        pdfImages: turn.tool_outcomes.find((receipt) => receipt.tool === "pdf_image_limit")?.outcome,
        completedActions: turn.tool_outcomes
          .filter((receipt) => receipt.key)
          .map(({ tool, outcome }) => ({ tool, outcome })),
      },
    };
  });
  if (!input) return;
  // A new attempt has a fresh computer. Supply previously reviewed images as
  // inputs so the helper can use them even if its new brief uses different words.
  if (input.allowImages && !job.continuation) {
    const images = await transaction(async (client) => {
      if (!(await liveTurn(client, scope))?.allow_images) return [];
      await client.query(workerScope);
      return (
        await client.query<{ image: string }>(
          "SELECT image FROM workspace_jobs j, jsonb_each_text(j.illustrations) r(key,image) WHERE j.turn_id=$1 AND image IS NOT NULL ORDER BY key",
          [scope.id],
        )
      ).rows;
    });
    images.forEach(({ image }, index) =>
      input.files.push({
        bound: false,
        name: `approved-artwork-${index + 1}.png`,
        source: "Reviewed artwork from the earlier attempt. Reuse where appropriate.",
        content: Buffer.from(image, "base64"),
      }),
    );
  }
  projectEvent("job_started", { parentId: input.parentId ?? undefined, count: input.files.length });
  const acquire = async () => {
    if (!job.config_id) throw new Error("The project computer is unavailable.");
    await checkLive();
    await transaction(async (client) => {
      await lockProjectLease(client, scope);
      await client.query("UPDATE workspace_jobs SET computer_requested=true WHERE turn_id=$1", [scope.id]);
    });
    job.computer_requested = true;
    projectEvent("sandbox_starting");
    const session = await openSandbox(job.turn_id, job.config_id);
    projectEvent("sandbox_opened");
    await checkLive();
    return session;
  };
  const previous = input.previous;
  const delivery = input.delivery;
  const sourceRecovery =
    previous || delivery
      ? {
          sourceTurn: previous?.id,
          ...(input.revisingAsset &&
            input.selectedAsset?.kind === "game" && {
              selectedGameTurn: input.selectedAsset.deliveryTurn ?? undefined,
            }),
          sourceStatus: previous?.project_checkpoint_status ?? undefined,
          ...(previous?.project_game_draft && { privateGameDraft: true }),
          latestDeliveryTurn: delivery?.id,
          latestDeliveryStatus: delivery?.project_checkpoint_status ?? undefined,
          latestDeliveryIsNewer: delivery?.newer_than_sources,
        }
      : undefined;
  const loadCheckpoint = async () => {
    if (!previous) return;
    return transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      if (!turn?.allow_workspace) throw new Error("Workspace turn expired");
      const checkpoint = (
        await client.query<{ project_checkpoint: Buffer }>(
          `SELECT project_checkpoint FROM turns WHERE id=$1 AND conversation_id=$2
         AND (context_revision=$3 OR ($7 AND retained_asset_revision=$3 AND status='complete'))
         AND (NOT checkpoint_web OR $4) AND (NOT checkpoint_images OR $5) AND profile_id=$6
         AND NOT private_google AND reply_withdrawn_at IS NULL`,
          [
            previous.id,
            turn.conversation_id,
            turn.context_revision,
            turn.allow_web,
            turn.allow_images,
            scope.profileId,
            input.revisingAsset,
          ],
        )
      ).rows[0]?.project_checkpoint;
      if (!checkpoint && input.revisingAsset && input.selectedAsset?.kind === "game")
        throw new SelectedGameUnavailable();
      if (checkpoint) await inheritSourcePermissions(client, scope, previous.id);
      return checkpoint;
    });
  };
  const consumed = [...(job.continuation?.consumed ?? [])];
  let published = false;
  const steer = () =>
    transaction(async (client) => {
      if (!(await liveTurn(client, scope))) throw new Error("Workspace turn expired");
      const { rows } = await client.query(
        `${projectAttemptsSql}
      SELECT s.id,s.question,s.project_brief FROM turns s JOIN attempts a ON a.id=s.steers_turn_id
      WHERE s.profile_id=$1 AND s.context_revision=a.context_revision AND (NOT s.private_google OR a.private_google)
      AND NOT(s.id=ANY($3::uuid[])) ORDER BY s.created_at,s.id`,
        [scope.profileId, scope.id, consumed],
      );
      const changes = [];
      for (const r of rows) {
        const files = await client.query<WorkspaceFile>(
          `SELECT name,content FROM chat_files
        WHERE profile_id=$1 AND turn_id=$2 AND (NOT requires_images OR (SELECT allow_images FROM profiles WHERE id=$1))
        ORDER BY position,id`,
          [scope.profileId, r.id],
        );
        changes.push({
          id: r.id,
          question: r.project_brief ? r.project_brief + "\nMember’s wording: " + r.question : r.question,
          files: files.rows,
          output: null as string | null,
        });
      }
      if (changes.length)
        changes[changes.length - 1].output = (
          await client.query("SELECT requested_output FROM turns WHERE id=$1", [scope.id])
        ).rows[0].requested_output;
      return { ids: rows.map((row) => row.id), changes };
    }).then(({ ids, changes }) => {
      consumed.push(...ids);
      return changes;
    });
  const publish = async (result: ProjectResult) =>
    transaction(async (client) => {
      const current = await liveTurn(client, scope);
      await lockProjectLease(client, scope);
      if (!current?.allow_workspace || current.conversation_mode !== "managed")
        throw new Error("Workspace turn expired");
      const remaining = await client.query(
        "SELECT 1 FROM turns WHERE steers_turn_id=$1 AND NOT(id=ANY($2::uuid[])) LIMIT 1",
        [scope.id, consumed],
      );
      if (remaining.rowCount) return false;
      if (current.private_google && result.file)
        throw new Error("Private Google results cannot publish a file");
      if (
        current.asset_ref &&
        !(await findAsset(
          client,
          { ...scope, revision: current.context_revision, selectedRef: current.asset_ref },
          current.asset_ref,
        ))
      )
        throw new Error("The selected original file is unavailable.");
      await client.query(workerScope);
      const gameRelease = isGameRom(result.file?.name);
      const mayKeepSources =
        !current.private_google &&
        (input.parentId || gameRelease || result.gameDraft) &&
        result.checkpoint &&
        (
          await client.query(
            "SELECT 1 FROM workspace_jobs WHERE turn_id=$1 AND profile_id=$2 AND NOT native_private_google",
            [scope.id, scope.profileId],
          )
        ).rowCount;
      if (gameRelease && (!mayKeepSources || result.checkpointStatus !== "complete"))
        throw new Error("Cannot publish a cartridge without its complete editable sources.");
      let checkpointStatus = result.checkpointStatus;
      if (result.checkpoint && !mayKeepSources) {
        if (checkpointStatus === "complete") result.answer += "\n\nI couldn’t retain the editable sources.";
        checkpointStatus = "unavailable";
      }
      if (result.checkpoint && mayKeepSources) {
        await client.query(
          `UPDATE turns SET project_checkpoint=NULL,project_sources=NULL,project_checkpoint_status='unavailable' WHERE profile_id=$1 AND conversation_id=$2
        AND status IN ('failed','complete') AND project_checkpoint IS NOT NULL
        AND (NOT project_game_draft OR ($3 AND context_revision=$4))
        AND NOT EXISTS (SELECT 1 FROM chat_files f WHERE f.turn_id=turns.id AND f.profile_id=turns.profile_id
          AND f.output AND f.family_preview_approved)`,
          [
            scope.profileId,
            current.conversation_id,
            Boolean(gameRelease || result.gameDraft),
            current.context_revision,
          ],
        );
        if (!(await storeCheckpoint(client, scope, result.checkpoint, checkpointSources(result.checkpoint))))
          throw new Error("Project source could not be retained.");
      } else {
        // Completion makes a turn eligible for unrelated future revisions. Only a
        // checkpoint supplied by the publication path may cross that boundary.
        await client.query(
          "UPDATE turns SET project_checkpoint=NULL,project_sources=NULL WHERE id=$1 AND project_checkpoint IS NOT NULL",
          [scope.id],
        );
      }
      if (
        current.asset_root &&
        result.file &&
        (current.requested_output === "gbc"
          ? !isGameRom(result.file.name)
          : result.file.name.split(".").at(-1)?.toLowerCase() !== current.requested_output)
      )
        throw new Error("The revision did not return the selected file type.");
      if (result.file)
        await client.query(
          "INSERT INTO chat_files(profile_id,turn_id,output,name,content,family_preview_approved,family_display_name,reviewed_pdf_text,preview_small,preview_large) VALUES($1,$2,true,$3,$4,true,$3,$5,$6,$7)",
          [
            scope.profileId,
            scope.id,
            result.file.name,
            result.file.content,
            result.file.pdfReading ? JSON.stringify(result.file.pdfReading) : null,
            result.file.preview?.small ?? null,
            result.file.preview?.large ?? null,
          ],
        );
      if (result.file && !gameRelease && input.delivery && !current.asset_ref)
        await linkProjectRevision(client, scope, input.delivery.id, result.file.name);
      const outcome = projectOutcome(result.answer, result.file?.name);
      await client.query(
        "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp(),tool_outcomes=tool_outcomes||$3::jsonb,project_waiting_for_input=$4,project_checkpoint_status=$5,project_game_draft=$6 WHERE id=$1",
        [
          scope.id,
          result.answer,
          JSON.stringify([outcome]),
          Boolean(result.needsInput),
          checkpointStatus ?? null,
          Boolean(result.gameDraft && mayKeepSources),
        ],
      );
      await postProjectResult(client, scope.profileId, scope.id, result.file?.name);
      published = true;
      return true;
    });
  const record = (tool: string, outcome: string) =>
    transaction(async (client) => {
      if (!(await liveTurn(client, scope))) return;
      await lockProjectLease(client, scope);
      await client.query("UPDATE turns SET tool_outcomes=tool_outcomes||$2::jsonb WHERE id=$1", [
        scope.id,
        JSON.stringify([{ tool, outcome }]),
      ]);
    });
  await phase(job.continuation ? "Resuming work on your project." : "Starting work on your project.");
  const result: ProjectResult = await runProject(
    acquire,
    scope.profileId,
    input.question,
    input.history,
    input.files,
    checkLive,
    input.allowImages,
    input.requestedOutput,
    {
      turnId: scope.id,
      managed: managedProject(scope),
      projectRequirements: input.context.projectContext && [
        input.context.projectContext.brief,
        ...input.context.projectContext.instructions.map((item) => item.brief ?? item.question),
      ],
      continuation: job.continuation ?? undefined,
      phase,
      saveStep: (state) =>
        transaction(async (client) => {
          if (!(await liveTurn(client, scope))) throw new ProjectRunStopped();
          await lockProjectLease(client, scope);
          await client.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
            scope.id,
            JSON.stringify(state),
          ]);
          await client.query(
            "UPDATE turns SET project_phase=$2,project_progress_at=now(),project_step=$3 WHERE id=$1",
            [
              scope.id,
              state.reviewCandidate ? "Checking the result for delivery." : "preparing",
              state.step + 1,
            ],
          );
        }),
      saveReview: (step, verdict, model, answer, file) =>
        transaction(async (client) => {
          const turn = await liveTurn(client, scope);
          if (!turn?.allow_workspace) throw new ProjectRunStopped();
          await lockProjectLease(client, scope);
          if (turn.private_google) return;
          const declined = verdict === "DECLINE";
          // Replaying a finished step can produce a different review. Keep both actual
          // receipts while making an identical replay idempotent.
          const receipt = createHash("sha256").update(JSON.stringify([model, verdict, answer, file?.name]));
          if (file) receipt.update(file.content);
          await client.query(
            `INSERT INTO project_reviews(profile_id,turn_id,step,reviewer,verdict,submission,filename,content,receipt)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 FROM workspace_jobs
          WHERE turn_id=$2 AND NOT native_private_google ON CONFLICT DO NOTHING`,
            [
              scope.profileId,
              scope.id,
              step,
              model,
              verdict,
              declined ? null : answer,
              declined ? null : file?.name,
              declined ? null : file?.content,
              receipt.digest(),
            ],
          );
        }),
      sourceRecovery,
      loadCheckpoint,
      saveDraft: (bytes) => saveProjectDraft(scope, bytes),
      nativeResult: (key) => readNativeProjectResult(scope, key),
      approvedGoogleAction: input.chatTools.google_result
        ? googleContinuationId(input.context.question)
        : undefined,
      reviewTables: (inputs, ids) =>
        withLiveJob(async (client, turn) => {
          if (
            turn.private_google ||
            !input.files.every((f) => f.bound) ||
            input.files.reduce((sum, f) => sum + f.content.length, 0) > reviewTableByteLimit
          )
            return;
          if (
            turn.asset_ref &&
            !(await findAsset(
              client,
              { ...scope, revision: turn.context_revision, selectedRef: turn.asset_ref },
              turn.asset_ref,
            ))
          )
            throw new ProjectRunStopped();
          return readReviewTables(client, scope, turn, input.delivery?.id ?? null, inputs, ids);
        }),
      evidence: () =>
        transaction(async (client) => {
          const turn = await liveTurn(client, scope);
          if (!turn?.allow_workspace) throw new Error("Workspace turn expired");
          if (!turn.allow_web || turn.private_google) return [];
          const evidence = new Map(turn.tool_sources.map((source) => [source.url, source]));
          for (const source of input.context.projectContext?.sources ?? []) {
            const current = evidence.get(source.url);
            if (!current || (source.accessed && !current.accessed)) evidence.set(source.url, source);
          }
          return [...evidence.values()];
        }),
      tools: input.chatTools,
      steer,
      publish,
      record,
    },
  );
  if (!published && !(await publish(result))) throw new Error("Project changed during review");
  projectEvent("published", { hasFile: Boolean(result.file) });
}

// A worker owns a job through a renewable row lease. No connection stays open
// across provider calls, so a NAT-dropped socket cannot strand a job.
const leaseSeconds = 90;
const heartbeatMs = 20_000;

async function claimWorkspaceJob(stop?: AbortSignal) {
  if (stop?.aborted) return;
  const token = randomUUID();
  return transaction(async (client) => {
    await client.query(workerScope);
    const {
      rows: [gate],
    } = await client.query("SELECT pg_try_advisory_xact_lock(738241,29) AS ok");
    if (!gate.ok || stop?.aborted) return;
    const {
      rows: [job],
    } = await client.query<Job>(
      `SELECT turn_id,profile_id,config_id,computer_requested,phase,attempts,continuation
       FROM workspace_jobs WHERE (due<=now() OR phase='working') AND (lease_until IS NULL OR lease_until<now())
       ORDER BY CASE WHEN due<=now() THEN 0 ELSE 1 END,due,turn_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!job) return;
    await client.query(
      `UPDATE workspace_jobs SET worker_version=2,phase=CASE WHEN phase='cleanup' THEN phase ELSE 'working' END,
       attempts=attempts+CASE WHEN phase='cleanup' THEN 0 ELSE 1 END,
       due=now()+interval '1 minute',lease_token=$2,lease_until=now()+make_interval(secs=>$3) WHERE turn_id=$1`,
      [job.turn_id, token, leaseSeconds],
    );
    return { ...job, lease: token };
  });
}

function renewLease(turnId: string, lease: string, lost: () => void) {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const beat = () => {
    void transaction(async (client) => {
      await client.query(workerScope);
      return (
        (
          await client.query(
            `UPDATE workspace_jobs SET lease_until=now()+make_interval(secs=>$3)
        WHERE turn_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
            [turnId, lease, leaseSeconds],
          )
        ).rowCount === 1
      );
    })
      .then(
        (owned) => {
          if (!owned) lost();
        },
        () => {
          /* The next beat retries before the lease expires. */
        },
      )
      .finally(() => {
        if (!stopped) timer = setTimeout(beat, heartbeatMs).unref();
      });
  };
  timer = setTimeout(beat, heartbeatMs).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function processWorkspaceJob(stop?: AbortSignal) {
  const job = await claimWorkspaceJob(stop);
  if (!job) return false;
  let leaseLost = false;
  const stopHeartbeat = renewLease(job.turn_id, job.lease, () => {
    leaseLost = true;
  });
  try {
    const scope = workerProjectScope(job);
    const claimed = job;
    let pendingTrace = Promise.resolve();
    const persist = (entry: object) => {
      pendingTrace = pendingTrace
        .then(() =>
          transaction(async (client) => {
            await setProfileScope(client, claimed.profile_id);
            await client.query("SELECT 1 FROM turns WHERE id=$1 FOR UPDATE", [scope.id]);
            await lockProjectLease(client, scope);
            await client.query(
              `UPDATE turns SET project_execution_trace=
          (CASE WHEN jsonb_array_length(project_execution_trace)=96 THEN project_execution_trace-0 ELSE project_execution_trace END)||$2::jsonb
          WHERE id=$1 AND profile_id=$3`,
              [claimed.turn_id, JSON.stringify([entry]), claimed.profile_id],
            );
          }),
        )
        .catch((error) => {
          if (!(error instanceof ProjectWorkerDetached)) console.warn("Project trace persistence unavailable");
        });
    };
    let failure = "I couldn’t finish this project.";
    let deferred = false;
    let serviceUnavailable = false;
    await withProjectTrace({ turnId: claimed.turn_id, attempt: claimed.attempts + 1, persist }, async () => {
      try {
        // A reclaimed lease means the old process stopped. The persisted deadline
        // bounds recovery; completed jobs and expired turns need only cleanup.
        if (claimed.phase !== "cleanup") {
          projectEvent("job_claimed", { reason: claimed.phase === "working" ? "recovered_lease" : "queued" });
          await doJob(claimed, () => leaseLost || !!stop?.aborted);
        }
      } catch (error) {
        if (error instanceof ProjectWorkerDetached || leaseLost) {
          serviceUnavailable = error instanceof ProjectServiceUnavailable;
          leaseLost = true;
          projectEvent("job_waiting", { reason: serviceUnavailable ? "workspace_unavailable" : "lease_lost" });
          return;
        }
        if (
          error instanceof HarnessCapacityError ||
          error instanceof ManagedProjectConnectionPending ||
          error instanceof ManagedProjectRetryPending ||
          error instanceof ProjectReviewPending
        ) {
          const retrying = error instanceof ManagedProjectRetryPending;
          const reconnecting = error instanceof ManagedProjectConnectionPending;
          const reviewing = error instanceof ProjectReviewPending;
          const gameComputerUnavailable = reviewing && error.reason === "game_computer_unavailable";
          const pause = reconnecting
            ? 5 + Math.round(Math.random() * 5)
            : retrying || reviewing
              ? error.retryAfterSeconds
              : 15;
          const progress = reconnecting
            ? "Reconnecting…"
            : reviewing && !gameComputerUnavailable
              ? "Waiting to finish checking your result."
              : "Waiting to get started…";
          const reason = reconnecting || retrying || reviewing ? error.reason : "session_quota_exceeded";
          deferred = await transaction(async (client) => {
            if (!(await liveTurn(client, scope))) return false;
            await client.query(workerScope);
            const queued = await client.query(
              `UPDATE workspace_jobs j SET phase='queued',due=now()+make_interval(secs=>$2),
              lease_token=NULL,lease_until=NULL
              FROM turns t WHERE j.turn_id=$1 AND j.lease_token=$3 AND j.lease_until>clock_timestamp() AND t.id=j.turn_id AND t.deadline>clock_timestamp()+make_interval(secs=>$2)`,
              [scope.id, pause, claimed.lease],
            );
            if (!queued.rowCount) return false;
            await client.query("UPDATE turns SET project_phase=$2,project_progress_at=now() WHERE id=$1", [
              scope.id,
              progress,
            ]);
            return true;
          });
          if (deferred) {
            projectEvent("job_waiting", { reason, retry: true });
            return;
          }
          failure = reviewing
            ? "I ran out of time checking my work."
            : reconnecting
              ? "I couldn’t reconnect in time."
              : "I couldn’t get started in time.";
        }
        // Only include known application errors. Provider bodies and guest output are private.
        const message =
          error instanceof Error &&
          /^(?:(?:Workspace inference|Sandbox provider) HTTP \d{3}|Invalid workspace answer|Incomplete (?:workspace answer|workbook review|result review|workspace transfer)|Project exceeded its step limit|Project was interrupted too many times|Workspace turn expired|File upload failed|Managed project computer changed|Invalid managed input|Managed(?: project permission| turn| run) expired|Unsupported workspace image|Workspace library setup failed|Project working directory unavailable|Missing execution result)$/.test(
            error.message,
          )
            ? error.message
            : "Project operation failed";
        const detail = error instanceof Error ? error.message : "";
        if (error instanceof ProjectReviewExhausted || error instanceof SelectedGameUnavailable)
          failure = error.message;
        else if (error instanceof Error && error.name === "TimeoutError") failure = "I ran out of time.";
        else if (
          (error instanceof Error && error.name === "AbortError") ||
          detail === "Project was interrupted too many times"
        )
          failure = "I got interrupted before I could finish.";
        else if (error instanceof ManagedTerminalEvent && error.event === "run.human_input_requested")
          failure = "I needed help with a step I can’t show in this chat.";
        else if (error instanceof IncompleteManagedReply) failure = "I only got part of the result.";
        else if (error instanceof ProviderError)
          failure =
            error.operation === "input"
              ? "I couldn’t get started."
              : "I lost the connection before I could finish.";
        else if (detail === "Managed project computer changed" || detail === "Unconfirmed managed project run")
          failure = "I couldn’t reconnect to the project safely.";
        else if (detail.includes("permission") || detail === "Workspace turn expired")
          failure = "The project expired or its permissions changed.";
        else if (
          detail.includes("upload") ||
          detail.includes("Sandbox provider") ||
          detail === "Incomplete workspace transfer"
        )
          failure = "I couldn’t finish moving the file.";
        else if (detail.includes("step limit"))
          failure = "I reached the project’s work limit before I could finish.";
        projectEvent("job_error", { reason: message === "Project operation failed" ? failure : message });
      }
    });
    await pendingTrace;
    if (leaseLost) {
      stopHeartbeat();
      // A replacement keeps its own token. A DB outage lets our lease expire.
      // Give operators time to restore missing configuration between claims.
      await transaction(async (client) => {
        if (serviceUnavailable) {
          await setProfileScope(client, scope.profileId);
          await client.query("SELECT id FROM turns WHERE id=$1 FOR UPDATE", [scope.id]);
        }
        await client.query(workerScope);
        const released = await client.query(
          `UPDATE workspace_jobs SET phase='queued',due=now()+make_interval(secs=>$3),
          lease_token=NULL,lease_until=NULL WHERE turn_id=$1 AND lease_token=$2 AND phase='working'`,
          [scope.id, scope.projectLease, serviceUnavailable ? 30 : 5],
        );
        if (serviceUnavailable && released.rowCount)
          await client.query(
            `UPDATE turns SET project_phase='Waiting for the project service to recover.',
            project_progress_at=now() WHERE id=$1 AND status='running'`,
            [scope.id],
          );
      }).catch(() => {});
      return true;
    }
    if (deferred) return true;
    const markedFailed = await transaction(async (client) => {
      await liveTurn(client, scope);
      await client.query(workerScope);
      const owned = await client.query(
        `UPDATE workspace_jobs SET phase='cleanup',due=now()+interval '1 minute'
          WHERE turn_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
        [job.turn_id, job.lease],
      );
      if (!owned.rowCount) throw new ProjectWorkerDetached();
      await setProfileScope(client, job.profile_id);
      const failed = await client.query(
        `UPDATE turns SET status='failed',
          project_failure=CASE WHEN deadline<=now() THEN $4 ELSE $3 END,
          tool_outcomes=tool_outcomes||jsonb_build_array(jsonb_build_object('tool','project',
            'outcome',CASE WHEN deadline<=now() THEN $4 ELSE $3 END))
          WHERE profile_id=$1 AND id=$2 AND status='running'`,
        [job.profile_id, job.turn_id, failure, workspaceDeadlineMessage],
      );
      await postProjectResult(client, job.profile_id, job.turn_id);
      return failed.rowCount;
    });
    if (markedFailed) projectEvent("failed", { turnId: job.turn_id });
    try {
      if (job.computer_requested && job.config_id) {
        await removeSandbox(job.turn_id, job.config_id);
        projectEvent("sandbox_removed", { turnId: job.turn_id });
      }
    } catch (error) {
      projectEvent("cleanup_error", { turnId: job.turn_id });
      throw error;
    }
    await transaction(async (client) => {
      await client.query(workerScope);
      await client.query("DELETE FROM workspace_jobs WHERE turn_id=$1 AND lease_token=$2", [
        job.turn_id,
        job.lease,
      ]);
    });
    return true;
  } catch (error) {
    if (error instanceof ProjectWorkerDetached) return true;
    throw error;
  } finally {
    stopHeartbeat();
  }
}

export function startWorkspaceWorker() {
  const shutdown = new AbortController();
  const idle = new Set<() => void>();
  const active = new Set<Promise<void>>();
  let closeListener: (() => void) | undefined;
  let listener: Promise<void> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let notification = 0;
  const wake = () => {
    notification++;
    for (const resume of [...idle]) resume();
  };
  async function listen() {
    const client = await db.connect();
    let ping: NodeJS.Timeout | undefined;
    try {
      if (shutdown.signal.aborted) return;
      await new Promise<void>((resolve, reject) => {
        closeListener = resolve;
        client.once("error", reject);
        client.once("end", resolve);
        client.on("notification", wake);
        client.query("LISTEN sammy_project_ready").then(wake, reject);
        // A silently dropped socket never delivers another notification. A
        // bounded ping surfaces it so the listener reconnects.
        ping = setInterval(() => {
          client.query("SELECT 1").catch(reject);
        }, 60_000).unref();
      });
    } finally {
      clearInterval(ping);
      closeListener = undefined;
      client.off("notification", wake);
      client.release(true);
    }
  }
  const connect = () => {
    listener = listen()
      .catch(() => console.warn("Project notification listener unavailable"))
      .finally(() => {
        if (!shutdown.signal.aborted) reconnect = setTimeout(connect, 5000).unref();
      });
  };
  connect();
  function poll() {
    if (shutdown.signal.aborted) return;
    const slot = runSlot().finally(() => {
      active.delete(slot);
    });
    active.add(slot);
  }
  async function runSlot() {
    const observed = notification;
    let delay = 2500;
    try {
      if (await processWorkspaceJob(shutdown.signal)) delay = 0;
    } catch {
      console.warn("Project queue unavailable");
      delay = 15000;
    }
    if (shutdown.signal.aborted) return;
    const resume = () => {
      if (!idle.delete(resume)) return;
      clearTimeout(timer);
      poll();
    };
    const timer = setTimeout(resume, notification === observed ? delay : 0);
    timer.unref();
    idle.add(resume);
  }
  // Independent jobs get independent slots. Polling recovers missed notifications.
  for (let slot = 0; slot < 2; slot++) poll();
  return async () => {
    shutdown.abort();
    clearTimeout(reconnect);
    closeListener?.();
    for (const resume of idle) resume();
    await Promise.all([listener, ...active]);
  };
}
