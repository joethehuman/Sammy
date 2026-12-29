import { copyProjectVersion } from "./version-copy";
import { changedMediaAccess } from "./artifact-request";
import { projectInteractionSql, type ProjectTarget } from "./project-interaction";
import { latestProjectSql, projectDetailsSql, projectMessage, type ProjectStatus } from "./project-status";
import { workspaceWorkerScope } from "./project-worker-lease";
import { isAssetRef, type AssetRef } from "./asset-reference";
import { assetContent, findAsset, type ResolvedAsset } from "./revisable-assets";
import { transaction } from "./db";
import { reviewFamilyPublication } from "./family-publication";
import { conversationArtwork } from "./saved-artwork";
import { readArtworkFile } from "./family-media";
import { generatedTitle, fallbackTitle } from "./chat-title";
import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { projectEvent } from "./project-trace";
import {
  isGameRom,
  requestedOutput,
  projectFileSlots,
  originalFileLimit,
  answerFileLimit,
} from "./workspace-files";
import { uuid } from "./household";
import { familySafeText } from "./family-policy";
import { directTurnScope } from "./agent-binding";
import { liveTurn, type Scope } from "./family-context";
import { queueWorkspace } from "./workspace-queue";
import { projectChoices } from "./chat-history";
import { selectedProjectCheckpoint } from "./project-draft";
import { projectRequiresArtwork } from "./project-inputs";
import type { DeviceWrite } from "./device-write";

type RetrySource = {
  separate_file?: boolean;
  failed_id: string;
  request_id: string;
  input_id: string | null;
  asset_ref?: AssetRef | null;
  asset_root?: AssetRef | null;
};

export async function projectRequestContext(
  client: PoolClient,
  profileId: string,
  originId: string,
  managed: boolean,
) {
  // A new project can use nearby conversation without inheriting other projects' briefs or results.
  const { rows } = await client.query<{ question: string; answer: string | null }>(
    `SELECT CASE WHEN $3 THEN coalesce(t.family_display_question,t.question) ELSE t.question END AS question,
       CASE WHEN $3 THEN t.family_display_answer ELSE t.answer END AS answer
     FROM turns receipt JOIN turns parent ON parent.id=coalesce(receipt.retry_request_id,receipt.id)
       AND parent.profile_id=receipt.profile_id
     JOIN turns t ON t.profile_id=parent.profile_id AND t.conversation_id=parent.conversation_id
       AND t.context_revision=parent.context_revision AND t.created_at<parent.created_at
     WHERE receipt.id=$1 AND receipt.profile_id=$2 AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND NOT t.private_google
       AND (NOT $3 OR t.family_display_answer IS NOT NULL)
       AND t.project_discussion_for IS NULL AND t.project_result_for IS NULL AND t.steers_turn_id IS NULL
       AND NOT EXISTS (SELECT FROM turns child WHERE child.origin_turn_id=t.id AND child.profile_id=t.profile_id)
     ORDER BY t.created_at DESC LIMIT 4`,
    [originId, profileId, managed],
  );
  return rows.reverse();
}

type RetryPin = Pick<RetrySource, "failed_id" | "request_id">;
export type RetryCandidate = RetryPin & { title: string | null; confirmation?: string };

function sameRetry(a: RetryCandidate, b: RetryCandidate) {
  return a.failed_id === b.failed_id && a.request_id === b.request_id && a.confirmation === b.confirmation;
}

// A diagnostic exchange in a project can still be followed by a fresh
// request to retry. Assent, however, belongs only to the immediately
// preceding, visible and unexpired offer in the same conversation.
async function retryState(client: PoolClient, scope: Scope) {
  const turn = await liveTurn(client, scope);
  if (
    !turn?.allow_workspace ||
    turn.archived ||
    turn.private_google ||
    turn.project_discussion_for ||
    turn.origin_turn_id ||
    turn.reply_withdrawn_at ||
    turn.asset_ref
  )
    return {};
  const params = [scope.profileId, turn.conversation_id, turn.context_revision, scope.id];
  const {
    rows: [offer],
  } = await client.query<{ id: string; failed: string; request: string; answer: string; open: boolean }>(
    `
    WITH recent AS (
      SELECT t.id,t.status,t.tool_outcomes,t.reply_withdrawn_at,t.private_google,t.family_display_answer,t.answer,t.answered_at,
        row_number() OVER (ORDER BY greatest(t.created_at,t.project_failed_at) DESC,t.id DESC) AS position
      FROM turns t WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3 AND id<>$4
        AND t.origin_turn_id IS NULL AND t.project_result_for IS NULL
      ORDER BY greatest(t.created_at,t.project_failed_at) DESC,t.id DESC LIMIT 2
    )
    SELECT t.id,r->>'failed' AS failed,r->>'request' AS request,r->>'outcome' AS answer,
      t.position=1 AND t.status='complete' AND t.reply_withdrawn_at IS NULL AND NOT t.private_google
      AND t.family_display_answer=r->>'outcome' AND t.answer=r->>'outcome'
      AND t.answered_at>clock_timestamp()-interval '10 minutes' AS open
    FROM recent t CROSS JOIN LATERAL jsonb_array_elements(t.tool_outcomes) r
    WHERE r->>'tool'='project_retry_confirmation' ORDER BY t.position LIMIT 1`,
    params,
  );
  const pin = offer?.open ? offer : undefined;
  const {
    rows: [source],
  } = await client.query<
    RetrySource & {
      title: string;
      output: string | null;
      thread_id: string | null;
      display_title: string | null;
      brief: string | null;
      private_title: boolean | null;
    }
  >(
    `WITH latest AS (
       SELECT t.* FROM turns t WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3
         AND t.id<>$4 AND t.status IN ('complete','failed','cancelled')
         AND (CASE WHEN $6::uuid IS NOT NULL THEN t.id=$6 ELSE NOT $5 OR (t.origin_turn_id IS NOT NULL AND t.workspace_turn) END)
       ORDER BY greatest(t.created_at,t.project_failed_at) DESC,t.id DESC LIMIT 1
     )
     SELECT child.id AS failed_id,child.separate_file,child.asset_ref,child.asset_root,child.project_brief AS brief,(SELECT c.family_display_title FROM conversations c WHERE c.id=child.conversation_id AND c.profile_id=child.profile_id) AS display_title,request.id AS request_id,parent.failed_project_title AS title,parent.requested_output AS output,
       coalesce(parent.project_input_turn_id,request.id) AS input_id,child.conversation_id AS thread_id,
       (SELECT c.private_google_title FROM conversations c WHERE c.id=child.conversation_id AND c.profile_id=child.profile_id) AS private_title
     FROM latest l LEFT JOIN turns updated ON updated.id=l.project_result_for AND updated.profile_id=l.profile_id
     LEFT JOIN turns pinned ON pinned.id=$7::uuid AND pinned.profile_id=l.profile_id AND pinned.context_revision=l.context_revision
     JOIN turns parent ON parent.id=coalesce(pinned.origin_turn_id,updated.origin_turn_id,l.origin_turn_id,l.id)
       AND parent.profile_id=l.profile_id AND parent.context_revision=l.context_revision
     JOIN turns request ON request.id=coalesce(parent.retry_request_id,parent.id)
       AND request.profile_id=l.profile_id AND request.context_revision=l.context_revision
     LEFT JOIN turns child ON child.origin_turn_id=parent.id AND child.status='failed' AND child.profile_id=l.profile_id
       AND (NOT $5 OR child.id=l.id OR child.conversation_id=$2 AND $6 IS NOT NULL)
     WHERE parent.project_failed_at IS NOT NULL AND (NOT $5 OR l.status='failed' OR $6 IS NOT NULL)
       AND ($6 IS NULL OR (child.id=$7 AND request.id=$8 AND child.status='failed'))
       AND ($6 IS NULL OR NOT EXISTS (SELECT FROM conversations c WHERE c.id=child.conversation_id AND c.archived))
       AND NOT EXISTS (SELECT FROM turns newer WHERE newer.profile_id=child.profile_id
         AND newer.conversation_id=child.conversation_id AND newer.context_revision=l.context_revision
         AND newer.origin_turn_id IS NOT NULL AND (newer.project_retry_of=child.id OR
           (newer.created_at,newer.id)>(child.created_at,child.id) OR newer.status IN ('pending','running')))
       AND l.reply_withdrawn_at IS NULL AND parent.reply_withdrawn_at IS NULL
       AND request.reply_withdrawn_at IS NULL AND child.reply_withdrawn_at IS NULL
       AND NOT l.private_google AND NOT parent.private_google
       AND NOT request.private_google AND (child.id IS NULL OR NOT child.private_google)`,
    [...params, Boolean(turn.project_title), pin?.id ?? null, pin?.failed ?? null, pin?.request ?? null],
  );
  const candidate: RetryCandidate | undefined =
    source?.failed_id && !source.private_title
      ? {
          failed_id: source.failed_id,
          request_id: source.request_id,
          title: source.display_title,
          confirmation: pin?.id,
        }
      : undefined;
  return { source, candidate: offer && !pin ? undefined : candidate };
}

// Never hold a database lock during inference. Re-read the exact binding
// under the profile lock before accepting work, including cross-thread races.
export async function retryCandidate(client: PoolClient, scope: Scope) {
  return (await retryState(client, scope)).candidate;
}

export async function retryFailedProject(client: PoolClient, scope: Scope, expected?: RetryCandidate) {
  const { source, candidate } = await retryState(client, scope);
  if (!source || (expected && (!candidate || !sameRetry(candidate, expected)))) return false;
  return startProject(
    client,
    scope,
    { title: source.title, threadId: source.thread_id, output: source.output, newProject: true },
    source,
    source.display_title ?? undefined,
    source.brief ?? undefined,
  );
}

function projectTitle(question: string, command: Record<string, unknown>, retry?: RetrySource) {
  const proposed = typeof command.title === "string" ? command.title.trim() : "";
  const suggestedTitle = proposed === question ? undefined : generatedTitle(proposed);
  return retry && familySafeText(proposed, 80) ? proposed : (suggestedTitle ?? fallbackTitle(question));
}

function branching(command: Record<string, unknown>) {
  return (
    command.operation === "fork" ||
    (!command.operation && command.newProject === true && command.reviseAsset === true)
  );
}

function revisesSelectedAsset(asset: ResolvedAsset, command: Record<string, unknown>) {
  return (
    command.reviseAsset === true ||
    (asset.kind === "game" &&
      Boolean(asset.threadId) &&
      command.newProject !== true &&
      command.answerOnly !== true &&
      command.threadOnly !== true &&
      !command.operation &&
      (!command.output || command.output === "gbc"))
  );
}

function assetRevisionOutput(asset: ResolvedAsset) {
  if (asset.kind === "image") return "png";
  if (asset.kind === "pdf") return "pdf";
  if (asset.kind === "game") return "gbc";
  return asset.kind === "file" ? requestedOutput(asset.filename?.split(".").at(-1)?.toLowerCase()) : null;
}

// Taken from the decision context, never from model-supplied arguments.
export type ProjectBinding = {
  id: string;
  attempt?: string | null;
  prompt?: string | null;
  running?: boolean;
  status?: ProjectStatus["stage"] | null;
};
type Approval = { projects?: readonly ProjectBinding[]; acknowledgement?: string; accessEpoch?: number | null };
type PdfImages = "original" | "none" | "new";

async function setPdfImages(client: PoolClient, turn: string, images: PdfImages) {
  const outcome =
    images === "original"
      ? "Include the exact selected image. No other images."
      : "Use text only. Leave out all pictures.";
  // The active job can receive a later correction in either direction.
  await client.query(
    `UPDATE turns t SET tool_outcomes=coalesce((
    SELECT jsonb_agg(r ORDER BY n) FROM jsonb_array_elements(t.tool_outcomes) WITH ORDINALITY AS rows(r,n)
    WHERE r->>'tool' IS DISTINCT FROM 'pdf_image_limit'
  ),'[]'::jsonb)||$2::jsonb WHERE id=$1`,
    [turn, JSON.stringify(images === "new" ? [] : [{ tool: "pdf_image_limit", outcome }])],
  );
}

// Review outside the transaction that publishes the receipt. If a target is
// renamed during review, only the reviewed name can be spoken or displayed.
// An intervening permission change invalidates even a successful review.
export async function startReviewedProject(
  scope: Scope,
  command: Record<string, unknown>,
  signal?: AbortSignal,
  write?: DeviceWrite,
  images?: PdfImages,
  projects?: readonly ProjectBinding[],
) {
  const candidate = await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    if (!turn || turn.private_google || turn.origin_turn_id) return null;
    if (!turn.allow_workspace) return { accessEpoch: null, title: undefined };
    const selected = (title?: string) => ({ accessEpoch: turn.access_epoch, title });
    if (turn.conversation_mode !== "managed") return selected();
    if (branching(command)) return selected(projectTitle(turn.question, command));
    const ref = images === "none" ? undefined : (command.assetRef ?? turn.asset_ref);
    if (isAssetRef(ref)) {
      const original = await findAsset(
        client,
        { ...scope, revision: turn.context_revision, turnId: scope.id, selectedRef: turn.asset_ref },
        ref,
      );
      if (
        original?.threadId &&
        (revisesSelectedAsset(original, command) || (command.operation && !command.threadId))
      ) {
        return selected(
          (
            await projectChoices(
              client,
              scope.profileId,
              turn.conversation_id,
              turn.context_revision,
              original.threadId,
            )
          )[0]?.title,
        );
      }
    }
    if (turn.project_title && command.threadId === turn.conversation_id) return selected(turn.project_title);
    if (typeof command.threadId === "string" && uuid.test(command.threadId)) {
      return selected(
        (
          await projectChoices(
            client,
            scope.profileId,
            turn.conversation_id,
            turn.context_revision,
            command.threadId,
          )
        )[0]?.title,
      );
    }
    if (turn.project_title && !turn.archived && command.newProject !== true && command.threadOnly !== true)
      return selected(turn.project_title);
    return selected(projectTitle(turn.question, command));
  });
  if (candidate === null) return false;
  const brief =
    typeof command.brief === "string" && familySafeText(command.brief.trim(), 2000)
      ? command.brief.trim()
      : undefined;
  const approve = async (text?: string) =>
    candidate.accessEpoch !== null &&
    text &&
    (await reviewFamilyPublication(text, scope.profileId, signal, undefined, scope.id)) === "allowed"
      ? text
      : undefined;
  const reply =
    !command.operation &&
    typeof command.acknowledgement === "string" &&
    familySafeText(command.acknowledgement.trim(), 240)
      ? command.acknowledgement.trim()
      : undefined;
  const [approved, reviewedBrief, acknowledgement] = await Promise.all([
    approve(candidate.title),
    approve(brief),
    approve(reply),
  ]);
  await write?.claim(signal);
  return transaction((client) => {
    signal?.throwIfAborted();
    return startProject(client, scope, command, undefined, approved, reviewedBrief, images, {
      projects,
      acknowledgement,
      accessEpoch: candidate.accessEpoch,
    });
  });
}

// Re-read under the same profile lock as publication. Loading an original
// from an answered prompt must preserve its version and the full file chain.
async function projectTarget(client: PoolClient, scope: Scope, thread: string) {
  const {
    rows: [row],
  } = await client.query<{ target: ProjectTarget | null }>(
    `SELECT ${projectInteractionSql(true)} AS target FROM conversations c WHERE c.profile_id=$1 AND c.id=$2`,
    [scope.profileId, thread],
  );
  return row?.target;
}

// Only the exact selected row overlaps the batch. On replay, position zero
// in the failed job is the original we reopen separately. Keep all other rows
// (including legacy duplicates) in their recorded positions.
async function projectBatch(
  client: PoolClient,
  scope: Scope,
  turn: { context_revision: number; conversation_id: string },
  useFiles: boolean,
  original?: AssetRef,
  retry?: RetrySource,
) {
  const selected = !retry && original?.startsWith("file:") ? original.slice(5) : null;
  const {
    rows: [batch],
  } = await client.query<{ id: string; replay: boolean; files: string[]; artwork: boolean }>(
    `SELECT chosen.*, EXISTS (SELECT FROM chat_files f WHERE f.profile_id=$1 AND f.id=ANY(chosen.files)
       AND f.requires_images) AS artwork FROM (
     SELECT t.id, t.id IS NOT DISTINCT FROM $7::uuid AS replay,
       ARRAY(SELECT f.id FROM chat_files f WHERE f.turn_id=t.id AND f.profile_id=t.profile_id
         AND (t.id IS DISTINCT FROM $7::uuid OR f.position>0)
         AND (NOT f.output OR f.family_preview_approved) AND f.id IS DISTINCT FROM $8::uuid
         ORDER BY f.output DESC,f.position,f.id FOR SHARE OF f) AS files
     FROM turns t WHERE t.profile_id=$1 AND t.context_revision=$2 AND NOT t.private_google
       AND t.reply_withdrawn_at IS NULL AND (t.id=$3 OR t.project_discussion_for IS NULL)
       AND EXISTS (SELECT FROM chat_files f WHERE f.turn_id=t.id AND f.profile_id=t.profile_id)
       AND (t.id=$3 OR t.id=$4 OR ($5 AND t.conversation_id=$6 AND t.status='complete'
            AND t.created_at <= (SELECT created_at FROM turns WHERE id=$3)))
     ORDER BY (t.id=$3) DESC,t.created_at DESC,t.id DESC LIMIT 1) chosen`,
    [
      scope.profileId,
      turn.context_revision,
      scope.id,
      retry?.input_id ?? null,
      !retry && useFiles,
      turn.conversation_id,
      original && retry ? retry.failed_id : null,
      selected,
    ],
  );
  return batch;
}

// Commit the spoken/web receipt and the independent project job together.
export async function startProject(
  client: PoolClient,
  scope: Scope,
  command: Record<string, unknown>,
  retry?: RetrySource,
  approvedTitle?: string,
  reviewedBrief?: string,
  images?: PdfImages,
  approval?: Approval,
) {
  const turn = await liveTurn(client, scope);
  if (!turn) return false;
  const finish = async (answer: string) => {
    await client.query(
      "UPDATE turns SET status='complete', answer=$2, family_display_answer=CASE WHEN $3 THEN $2 END, answered_at=clock_timestamp() WHERE id=$1",
      [scope.id, answer, turn.conversation_mode === "managed"],
    );
    return true;
  };
  if (!turn.allow_workspace) return finish("Parental controls have turned off projects for this profile.");
  if (turn.private_google)
    return finish(
      "I can use the private Google result in this conversation or another approved Google action.",
    );
  if (turn.origin_turn_id || turn.read_only) return false;
  if (approval?.accessEpoch !== undefined && approval.accessEpoch !== turn.access_epoch)
    return finish(changedMediaAccess);
  const changed = () => finish("The work changed while I was replying. I left the new version alone.");
  let fork = !retry && branching(command);
  if (fork) {
    if (
      !isAssetRef(command.assetRef ?? turn.asset_ref) ||
      command.threadId ||
      command.threadOnly ||
      command.answerOnly
    )
      return finish("Choose the exact version you want to copy.");
    command = { ...command, operation: undefined, newProject: true, reviseAsset: false };
  }
  const thread =
    typeof command.threadId === "string" && uuid.test(command.threadId)
      ? command.threadId
      : turn.project_title && !command.newProject && !command.threadOnly
        ? turn.conversation_id
        : undefined;
  const binding = approval?.projects?.find((p) => p.id === thread);
  const pending =
    thread && command.operation !== "status" ? await projectTarget(client, scope, thread) : undefined;
  if (
    pending &&
    turn.project_discussion_for &&
    thread === turn.conversation_id &&
    pending.id !== turn.project_discussion_for
  )
    return changed();
  if (
    pending &&
    approval?.projects &&
    (binding?.attempt !== pending.id ||
      (pending.state === "waiting" && (!binding.prompt || binding.prompt !== pending.prompt)))
  )
    return changed();
  if (pending?.state === "approval")
    return finish("That Google request needs your review on its approval card.");

  const answering = pending?.state === "waiting" && !command.operation ? pending : undefined;
  if (answering) {
    const {
      rows: [source],
    } = await client.query<{
      asset_ref: AssetRef | null;
      asset_root: AssetRef | null;
      separate_file: boolean;
      requested_output: string | null;
    }>("SELECT asset_ref,asset_root,separate_file,requested_output FROM turns WHERE profile_id=$1 AND id=$2", [
      scope.profileId,
      answering.id,
    ]);
    if (!source || (command.assetRef && source.asset_ref && command.assetRef !== source.asset_ref))
      return changed();
    command = {
      ...command,
      separateFile: source.separate_file,
      output: command.output ?? source.requested_output,
      ...(source.asset_ref && { assetRef: source.asset_ref, reviseAsset: Boolean(source.asset_root) }),
    };
    turn.asset_ref = source.asset_ref;
  } else if (binding?.status === "waiting" && !command.operation) return changed();

  let selectedAsset: ResolvedAsset | undefined;
  let assetInput: { name: string; content: Buffer } | undefined;
  if (images === "original" && (!turn.asset_ref || turn.asset_ref !== command.assetRef))
    return finish("Please select the original picture again.");
  const ref = images === "none" ? undefined : (command.assetRef ?? retry?.asset_ref ?? turn.asset_ref);
  let revising = command.reviseAsset === true || Boolean(retry?.asset_root);
  if (ref != null || (!command.operation && revising)) {
    if (!isAssetRef(ref) || (turn.asset_ref && turn.asset_ref !== ref))
      return finish("Choose the exact item you want me to use.");
    const area = {
      ...scope,
      revision: turn.context_revision,
      turnId: scope.id,
      selectedRef: turn.asset_ref ?? retry?.asset_ref,
    };
    selectedAsset = await findAsset(client, area, ref);
    if (!selectedAsset || (selectedAsset.kind === "image" && !turn.allow_images))
      return finish("That item is no longer available to this project.");
    if (command.operation) {
      if (!command.threadId && selectedAsset.threadId)
        command = { ...command, threadId: selectedAsset.threadId };
    } else {
      if (
        !retry &&
        command.newProject === true &&
        selectedAsset.kind === "game" &&
        !command.answerOnly &&
        !command.threadOnly &&
        (!command.output || command.output === "gbc")
      ) {
        if (command.threadId) return finish("Choose one version for the new game project.");
        fork = true;
      }
      if (fork) {
        const output = assetRevisionOutput(selectedAsset);
        if (!output || (ref.startsWith("file:") && !selectedAsset.deliveryTurn))
          return finish("Choose a published project file, or ask for a separate copy of this item.");
        command = { ...command, output };
      }
      revising ||= revisesSelectedAsset(selectedAsset, command);
      if (revising && selectedAsset.archived && selectedAsset.threadId)
        return finish("Restore that project before revising its file.");
      if (revising) {
        if (
          selectedAsset.kind === "game" &&
          (!selectedAsset.threadId ||
            !selectedAsset.deliveryTurn ||
            !(await selectedProjectCheckpoint(
              client,
              scope.profileId,
              selectedAsset.threadId,
              selectedAsset.deliveryTurn,
              turn,
            )))
        )
          return finish(
            "You can still play or download that game. I can’t change this version because its editable source is missing or restricted.",
          );
        const output = assetRevisionOutput(selectedAsset);
        if (!output)
          return finish("I can use that item as a source. Which format would you like for the new file?");
        command = { ...command, ...(selectedAsset.threadId && { threadId: selectedAsset.threadId }), output };
      }
      assetInput = await assetContent(client, area, selectedAsset).catch(() => undefined);
      if (!assetInput) return finish("I couldn’t open the original file. Try selecting it again.");
    }
  }
  let artwork: { name: string; content: Buffer } | undefined;
  if ((!images || images === "new") && command.artworkId != null) {
    const available =
      turn.allow_images && typeof command.artworkId === "string"
        ? await conversationArtwork(client, scope.profileId, turn)
        : [];
    const selected = available.find((item) => item.id === command.artworkId);
    if (!selected) return finish("I couldn’t open that saved picture. Which picture would you like to use?");
    if (!assetInput || selectedAsset?.ref !== `media:${selected.id}`) {
      artwork = await readArtworkFile(scope.profileId, selected).catch(() => undefined);
      if (!artwork) return finish("I couldn’t open that saved picture. Please try again.");
    }
  }
  const managed = turn.conversation_mode === "managed";
  const inspect = command.operation === "status" || command.operation === "cancel";
  if (inspect && !command.threadId && !turn.project_title) return finish("Which project do you mean?");
  let proposed = projectTitle(turn.question, command, retry);
  let target: { id: string; title: string };
  let selected:
    | { id: string; title: string; archived: boolean; game?: { filename: string; description: string } | null }
    | undefined;
  if (turn.project_title && command.threadId === turn.conversation_id) {
    selected = { id: turn.conversation_id, title: turn.project_title, archived: turn.archived };
  } else if (command.threadId != null) {
    if (typeof command.threadId === "string" && uuid.test(command.threadId))
      [selected] = await projectChoices(
        client,
        scope.profileId,
        turn.conversation_id,
        turn.context_revision,
        command.threadId,
      );
    // The exact reviewed file already establishes project ownership. After
    // a legacy context reset there may be no visible history in this project.
    if (!selected && revising && selectedAsset?.threadId && command.threadId === selectedAsset.threadId)
      selected = { id: selectedAsset.threadId, title: "Project", archived: selectedAsset.archived };
    if (!selected) return finish("Which project should I continue? Tell me its name.");
  } else if (turn.project_title && command.newProject !== true && command.threadOnly !== true) {
    selected = { id: turn.conversation_id, title: turn.project_title, archived: turn.archived };
  }
  // liveTurn holds the profile lock, which also serializes archive and restore.
  if (pending?.state === "unavailable" && !selected?.archived)
    return finish("I can’t change that project right now.");
  if (selected?.archived && inspect) return finish("That project is archived.");
  if (selected?.archived && selected.game === undefined) {
    const [archived] = await projectChoices(
      client,
      scope.profileId,
      turn.conversation_id,
      turn.context_revision,
      selected.id,
    );
    selected.game = archived?.game;
  }
  if (selected?.archived && (selected.game || command.output === "gbc")) {
    return finish("That game project is archived. Restore the project to keep editing its game.");
  }
  const active =
    selected && !selected.archived && command.operation !== "status"
      ? (
          await client.query<{ id: string; asset_ref: AssetRef | null }>(
            "SELECT id,asset_ref FROM turns WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3 AND origin_turn_id IS NOT NULL AND status='running' AND deadline>now() FOR UPDATE",
            [scope.profileId, selected.id, turn.context_revision],
          )
        ).rows[0]
      : undefined;
  if (
    active &&
    approval?.projects &&
    (!pending || pending.id !== active.id || !binding?.running || selected?.id !== thread)
  )
    return changed();
  if (binding?.running && !active && !command.operation) return changed();
  if (answering && selected?.id !== thread) return changed();
  // A model may first select a prior original here, after Send accepted this
  // message. Resolve the whole batch before creating or modifying any project.
  const batch =
    inspect || active
      ? undefined
      : await projectBatch(
          client,
          scope,
          turn,
          !answering && command.useFiles === true,
          selectedAsset?.ref,
          retry,
        );
  // A previously accepted image can arrive through an attachment, retry,
  // clarification or amendment even without a fresh artworkId.
  const previous = retry?.failed_id ?? answering?.id;
  const needsImages = Boolean(
    artwork ||
    selectedAsset?.kind === "image" ||
    batch?.artwork ||
    (previous && (await projectRequiresArtwork(client, scope.profileId, previous))),
  );
  if (needsImages && !turn.allow_images)
    return finish("That project uses saved artwork. Image access is off for this profile.");
  if (batch) {
    if (answering?.answerRoom != null && batch.files.length > answering.answerRoom)
      return finish(answerFileLimit(answering.answerRoom));
    const slots = projectFileSlots - Number(Boolean(assetInput));
    // A historical snapshot may already contain separate artwork at position 3.
    const snapshot = batch.replay || (!assetInput && retry && batch.id === retry.input_id);
    if (
      batch.files.length > slots + Number(Boolean(snapshot)) ||
      (command.threadOnly === true && !command.threadId && batch.files.length)
    ) {
      const reason =
        batch.files.length <= slots
          ? "Please tell me what to do with those files."
          : assetInput
            ? originalFileLimit
            : "Choose up to four files for this project.";
      const answer = "I haven’t started a project. " + reason;
      await client.query("UPDATE turns SET tool_outcomes=tool_outcomes||$2::jsonb WHERE id=$1", [
        scope.id,
        JSON.stringify([{ tool: "project_inputs", outcome: answer, needsSelection: true }]),
      ]);
      return finish(answer);
    }
  }
  if (fork && selectedAsset?.deliveryTurn) {
    // Seed the independent project after admission and attachment checks.
    // Bind the accepted job and all its retries to the new project's copy.
    const copy = await copyProjectVersion(
      client,
      {
        profileId: scope.profileId,
        ref: selectedAsset.ref,
        requestId: scope.id,
        operation: "fork",
        title: approvedTitle,
      },
      turn,
      selectedAsset,
    );
    if ("error" in copy) return finish(copy.error);
    if (!copy.threadId) throw Error("Missing project for the copied version");
    target = { id: copy.threadId, title: copy.title };
    selectedAsset = await findAsset(client, { ...scope, revision: turn.context_revision }, copy.ref);
    if (!selectedAsset) throw Error("Cannot open copied version");
    revising = true;
  } else if (selected && !selected.archived) {
    target = selected;
  } else {
    if (selected?.archived && command.threadId) proposed = selected.title;
    const title = managed && approvedTitle !== proposed ? "Project" : proposed;
    if (!familySafeText(title, 80) || /[\r\n]/.test(title))
      return finish("What would you like to call this project?");
    const {
      rows: [created],
    } = await client.query<{ id: string; title: string }>(
      "INSERT INTO conversations(profile_id,project_title,family_display_title) VALUES($1,$2,CASE WHEN $3 THEN $2 END) RETURNING id,project_title AS title",
      [scope.profileId, title, managed],
    );
    target = created;
  }
  const receiptTitle = managed && target.title !== approvedTitle ? "Project" : target.title;
  if (selected && !selected.archived && command.threadId && !inspect && !revising) {
    await client.query(
      "UPDATE conversations SET project_title=$3,family_display_title=CASE WHEN $4 THEN $3 END WHERE profile_id=$1 AND id=$2 AND project_title IS NULL",
      [scope.profileId, target.id, receiptTitle, managed],
    );
  }
  if (command.operation === "status") {
    return finish(await projectStatus(client, scope.profileId, target.id, turn.context_revision, receiptTitle));
  }
  if (command.operation === "cancel") {
    if (pending?.state === "waiting" && selected?.id === thread) {
      // Keep the reviewed question, files and checkpoint as history.
      await client.query(
        `UPDATE turns SET project_waiting_for_input=false,
        tool_outcomes=tool_outcomes||'[{"tool":"project","stopped":true}]'::jsonb WHERE id=$1`,
        [pending.id],
      );
      return finish(`Okay, I’ll leave “${receiptTitle}” there.`);
    }
    if (!active) return finish(`There’s no active work in “${receiptTitle}”.`);
    await client.query(
      `UPDATE turns SET status='cancelled',tool_outcomes=CASE WHEN conversation_id=$2
      THEN tool_outcomes||'[{"tool":"project","stopped":true}]'::jsonb ELSE tool_outcomes END
      WHERE id=$1`,
      [active.id, turn.conversation_id],
    );
    return finish(`I stopped work on “${receiptTitle}”.`);
  }
  // The original request always travels with the assignment. Keep the
  // reviewed goal even when the project was started inside its own thread.
  const delegatedBrief =
    reviewedBrief ??
    (managed && target.id !== turn.conversation_id
      ? active
        ? `Update “${receiptTitle}” using the member’s latest instruction. Keep the other requirements.`
        : `Complete “${receiptTitle}” using the member’s request and attachments. Check the result before delivery.`
      : null);
  if (retry && active) return false;
  // Record an acknowledgement only in the same transaction as its work.
  const acknowledge = async (fallback: string) => {
    if (approval?.projects)
      await client.query(
        `UPDATE turns SET project_discussion_for=NULL,
      tool_outcomes=tool_outcomes||'[{"tool":"project","acknowledged":true}]'::jsonb WHERE id=$1`,
        [scope.id],
      );
    return finish(approval?.acknowledgement ?? fallback);
  };
  if (active) {
    if (selectedAsset && active.asset_ref !== selectedAsset.ref)
      return finish(
        "This project is already working from another version. Wait for that revision or stop it before switching the source.",
      );
    if (images) await setPdfImages(client, active.id, images);
    await client.query(
      "UPDATE turns SET project_discussion_for=NULL,steers_turn_id=$2,project_brief=$3 WHERE id=$1",
      [scope.id, active.id, delegatedBrief],
    );
    if (artwork) {
      await client.query(
        "INSERT INTO chat_files(profile_id,turn_id,name,position,content,requires_images) VALUES($1,$2,$3,3,$4,true)",
        [scope.profileId, scope.id, artwork.name, artwork.content],
      );
      await client.query("UPDATE turns SET checkpoint_images=true WHERE id=$1", [active.id]);
    }
    const output = requestedOutput(command.output);
    if (output || command.answerOnly === true) {
      await client.query("UPDATE turns SET requested_output=$2 WHERE id=$1", [active.id, output]);
    }
    return acknowledge(`Got it. I’ll make that change to “${receiptTitle}”.`);
  }
  // The helper and retries inherit the original request's receipts.
  if (images && images !== "new") await setPdfImages(client, scope.id, images);
  const child = randomUUID();
  const session = directTurnScope(scope.profileId);
  const output = requestedOutput(command.output);
  const inserted = await client.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,session_id,origin_turn_id,tool_sources,checkpoint_web,checkpoint_images,speaker_name,requested_output,tool_outcomes,project_brief,google_member_id,model_settings,asset_ref,asset_root,created_at,separate_file)
    SELECT $1,t.profile_id,$2,t.context_revision,request.question,'running',$3,t.id,
      CASE WHEN request.checkpoint_web AND NOT $12 THEN '[]'::jsonb ELSE request.tool_sources END,
      $12 AND coalesce(request.checkpoint_web,false) AND request.tool_sources<>'[]'::jsonb,$13,t.speaker_name,
      coalesce($5::text, CASE WHEN NOT $8 AND (EXISTS (
        SELECT FROM turns previous JOIN chat_files f ON f.turn_id=previous.id AND f.profile_id=previous.profile_id
        WHERE previous.profile_id=t.profile_id AND previous.conversation_id=$2 AND previous.context_revision=t.context_revision
          AND previous.status='complete' AND NOT previous.private_google AND f.output AND f.family_preview_approved AND f.name ~* '[.]gbc?$'
      ) OR EXISTS (SELECT FROM turns draft WHERE draft.profile_id=t.profile_id AND draft.conversation_id=$2
        AND draft.context_revision=t.context_revision AND NOT draft.private_google AND draft.status='complete'
        AND draft.project_game_draft AND draft.project_waiting_for_input AND draft.project_checkpoint IS NOT NULL
      )) THEN 'gbc' END),request.tool_outcomes,$7,t.google_member_id,public.sammy_household_models(),$9,$10,clock_timestamp(),$11 FROM turns t
    JOIN turns request ON request.id=coalesce($6::uuid,t.id) AND request.profile_id=t.profile_id AND request.context_revision=t.context_revision
    WHERE t.id=$4 AND NOT request.private_google
    AND NOT EXISTS(SELECT FROM turns WHERE conversation_id=$2 AND id<>$4 AND status IN ('pending','running') AND deadline>now())
    ON CONFLICT DO NOTHING`,
    [
      child,
      target.id,
      session,
      scope.id,
      output,
      retry?.request_id ?? null,
      delegatedBrief,
      command.answerOnly === true,
      selectedAsset?.ref ?? null,
      revising ? (selectedAsset?.root ?? null) : null,
      !revising && (retry?.separate_file ?? command.separateFile === true),
      turn.allow_web,
      needsImages,
    ],
  );
  if (!inserted.rowCount && fork) throw Error("Could not accept the new project");
  if (!inserted.rowCount)
    return finish(`I’m still working in “${receiptTitle}”. Try that change when the result is ready.`);
  if (command.threadOnly === true && !command.threadId) {
    await client.query(
      "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp() WHERE id=$1",
      [child, "This project is ready."],
    );
    return finish(`I opened “${receiptTitle}”.`);
  }
  if (answering)
    await client.query(
      `UPDATE turns SET project_discussion_for=NULL,project_answer_to=$2,asset_ref=$3
    WHERE id=$1`,
      [scope.id, answering.id, turn.asset_ref],
    );
  if (batch?.files.length) {
    // The IDs, including distinct identical uploads, were locked in order before
    // creating the project. Never use LIMIT to silently truncate this copy.
    const copied = await client.query(
      `INSERT INTO chat_files(profile_id,turn_id,name,position,content,requires_images)
       SELECT f.profile_id,$1,f.name,CASE WHEN $5 THEN item.ordinal ELSE f.position END,f.content,f.requires_images
       FROM unnest($4::uuid[]) WITH ORDINALITY item(id,ordinal)
       JOIN chat_files f ON f.id=item.id AND f.profile_id=$2 AND f.turn_id=$3
       ORDER BY item.ordinal`,
      [child, scope.profileId, batch.id, batch.files, Boolean(assetInput) && !batch.replay],
    );
    if (copied.rowCount !== batch.files.length) throw new Error("Project inputs changed during handoff");
  }
  if (artwork)
    await client.query(
      "INSERT INTO chat_files(profile_id,turn_id,name,position,content,requires_images) VALUES($1,$2,$3,3,$4,true)",
      [scope.profileId, child, artwork.name, artwork.content],
    );
  if (assetInput)
    await client.query(
      "INSERT INTO chat_files(profile_id,turn_id,name,position,content,requires_images) VALUES($1,$2,$3,0,$4,$5)",
      [scope.profileId, child, assetInput.name, assetInput.content, selectedAsset?.kind === "image"],
    );
  await client.query("UPDATE turns SET retry_request_id=$2,project_input_turn_id=$3 WHERE id=$1", [
    scope.id,
    retry?.request_id ?? null,
    artwork || assetInput ? child : (batch?.id ?? null),
  ]);
  await queueWorkspace(client, { profileId: scope.profileId, sessionId: session, id: child });
  if (managed && retry?.failed_id) {
    // Only an explicit retry of this member's failed job can inherit its receipts.
    await client.query(workspaceWorkerScope);
    const source = [child, retry.failed_id, scope.profileId, target.id, turn.context_revision];
    await client.query(
      `UPDATE workspace_jobs j SET illustrations=CASE WHEN p.allow_images THEN f.project_retry_material->'images' ELSE '{}'::jsonb END,
      web_requests=CASE WHEN p.allow_web THEN f.project_retry_material->'research' ELSE '{}'::jsonb END
      FROM turns f JOIN profiles p ON p.id=f.profile_id WHERE j.turn_id=$1 AND f.id=$2 AND f.profile_id=$3
      AND f.conversation_id=$4 AND f.context_revision=$5 AND f.status='failed' AND f.project_retry_material IS NOT NULL`,
      source,
    );
    await client.query(
      `UPDATE turns t SET project_retry_of=f.id,project_reserved_usd=f.project_reserved_usd,research_calls=f.research_calls,
      tool_sources=CASE WHEN p.allow_web THEN f.tool_sources ELSE '[]'::jsonb END,
      checkpoint_web=p.allow_web AND coalesce(f.checkpoint_web,false)
      FROM turns f JOIN profiles p ON p.id=f.profile_id WHERE t.id=$1 AND f.id=$2 AND f.profile_id=$3
      AND f.conversation_id=$4 AND f.context_revision=$5 AND f.status='failed'`,
      source,
    );
  }
  projectEvent("queue_insert", { turnId: child, parentId: scope.id, requestId: retry?.request_id });
  return acknowledge(
    answering
      ? "Got it. I’ll pick up where we left off."
      : `I’m working on that in “${receiptTitle}”. You can keep talking to me here.`,
  );
}

async function projectStatus(
  client: PoolClient,
  profile: string,
  thread: string,
  revision: number,
  title: string,
) {
  const {
    rows: [latest],
  } = await client.query<{ details: ProjectStatus }>(
    `
    SELECT ${projectDetailsSql} AS details FROM (${latestProjectSql}) j
    JOIN conversations c ON c.id=j.conversation_id AND c.profile_id=j.profile_id`,
    [profile, thread, revision],
  );
  return projectMessage(latest?.details ?? null, title);
}

export async function postProjectResult(
  client: PoolClient,
  profile: string,
  child: string,
  publishedFile?: string,
) {
  // Web deliveries already include the file. A handheld listener also needs directions.
  const fileHint = !publishedFile
    ? null
    : isGameRom(publishedFile)
      ? "In the web app, open the game in the project thread and press Play."
      : "Open the project thread in the web app to view your file.";
  // Idempotent for cleanup retries. Never announce work from a forgotten revision.
  await client.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,answer,status,session_id,answered_at,project_result_for,tool_outcomes,family_display_answer,private_google,google_member_id)
     SELECT gen_random_uuid(),t.profile_id,CASE WHEN origin.archived OR parent.conversation_id=t.conversation_id THEN home.id ELSE parent.conversation_id END,t.context_revision,'Project update',
       CASE WHEN p.conversation_mode='managed' AND t.status='failed' THEN coalesce(t.project_failure,'I couldn’t finish this project.')||' You can ask me to try again.'
            WHEN t.status='complete' AND NOT t.private_google AND parent.voice_attempt_id IS NOT NULL AND $3::text IS NOT NULL THEN $3 || ' ' || left(t.answer,900)
            WHEN t.tool_outcomes @> '[{"tool":"project","code":true}]'::jsonb THEN 'Your code is ready in the project thread in the web app.'
            WHEN p.conversation_mode='managed' THEN left(t.answer,900)
            WHEN t.status='failed' THEN 'Update on “'||project.project_title||'”. '||coalesce(t.tool_outcomes->-1->>'outcome','I couldn’t finish this project.')
            ELSE 'Update on “'||project.project_title||'”. '||left(t.answer,900) END,
       'complete',t.session_id,clock_timestamp(),t.id,t.tool_outcomes,
       CASE WHEN p.conversation_mode='managed' THEN CASE WHEN t.status='failed' THEN coalesce(t.project_failure,'I couldn’t finish this project.')||' You can ask me to try again.'
            WHEN NOT t.private_google AND parent.voice_attempt_id IS NOT NULL AND $3::text IS NOT NULL THEN $3 || ' ' || left(t.family_display_answer,900)
            WHEN t.tool_outcomes @> '[{"tool":"project","code":true}]'::jsonb THEN 'Your code is ready in the project thread in the web app.'
            ELSE left(t.family_display_answer,900) END END,t.private_google,t.google_member_id
     FROM turns t JOIN turns parent ON parent.id=t.origin_turn_id AND parent.profile_id=t.profile_id
     JOIN conversations origin ON origin.id=parent.conversation_id AND origin.profile_id=parent.profile_id
     JOIN conversations project ON project.id=t.conversation_id JOIN conversations home ON home.profile_id=t.profile_id AND home.is_main
     JOIN profiles p ON p.id=t.profile_id AND p.context_revision=t.context_revision
     WHERE t.id=$1 AND t.profile_id=$2 AND t.status IN ('complete','failed') AND p.allow_workspace
     ON CONFLICT (project_result_for) DO NOTHING`,
    [child, profile, fileHint],
  );
}
