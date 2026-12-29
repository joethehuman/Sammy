import { stopMedia } from "./stop-work";
import { mediaReceipts } from "./media-status";
import { workspaceWorkerScope } from "./project-worker-lease";
import { assetResearch, locateAssets, queueAssetEdit } from "./asset-edits";
import { describeAsset } from "./describe-asset";
import { isAssetRef, type AssetRef } from "./asset-reference";
import { copyVersion } from "./version-copy";
import { canUseAsset, findAsset } from "./revisable-assets";
import { reserveProjectSpend } from "./project-budget";
import { createHash, randomUUID } from "node:crypto";
import { artifact, mediaDenied, saveQuote, type Save } from "./artifact-request";
import { resolveNoteReference } from "./note-reference";
import { printableRecipe, recipeFooter, printableRecipeFooter } from "./family-recipe";
import type { DocumentFormat } from "./work-intent";
import type { DeviceWrite } from "./device-write";
import { familyPublicationText } from "./family-publication";
import { type ProjectBinding, startReviewedProject } from "./project-threads";
import { isGoogleFileRead } from "./google-tools";
import { dispatchGoogleAction, googleActionResult, requestGoogleAction } from "./google-workspace";
import { deviceAlert } from "./device-alert";

import { locationReply, turnWeatherLocation } from "./turn-location";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { uuid } from "./household";
import { liveTurn, type Scope, type Turn } from "./family-context";
import {
  forecastWeather,
  linkedProjectSource,
  mergeToolSources,
  readWebSource,
  searchWeb,
  suppliedSource,
  type ToolSource,
  type ToolRead,
} from "./family-tools";
import { profileToolAvailability } from "./family-content";
import { familySafeText, isFamilyAnswer } from "./family-policy";
import { appropriateToSave } from "./family-inference";
import { historyGuidance, readRecall, searchRecall } from "./conversation-recall";
import type { MemoryRequest } from "./automatic-memory";

async function sources(client: PoolClient, scope: Scope, turn: Turn) {
  const previous = await client.query<{ tool_sources: ToolSource[] }>(
    `SELECT tool_sources FROM turns WHERE profile_id=$1 AND conversation_id=$2 AND context_revision=$3
     AND status='complete' AND NOT private_google AND reply_withdrawn_at IS NULL AND tool_sources <> '[]'::jsonb ORDER BY created_at DESC,id DESC LIMIT 5`,
    [scope.profileId, turn.conversation_id, turn.context_revision],
  );
  return [...turn.tool_sources, ...previous.rows.flatMap((t) => t.tool_sources)];
}

type Command = Record<string, unknown>;
const familyCommands = new Set([
  "project",
  "cancel_media",
  "memory",
  "note",
  "image",
  "edit_photo",
  "edit_pdf",
  "find_image",
  "generate_image",
  "pdf",
  "recipe",
  "device_alert",
  "google_action",
]);

export function isFamilyCommand(kind: unknown) {
  return typeof kind === "string" && familyCommands.has(kind);
}

export function isResearchDecision(command: Command) {
  return (
    (command.kind === "google_action" && isGoogleFileRead(command.tool)) ||
    [
      "weather",
      "location",
      "search",
      "read",
      "google_result",
      "recall_search",
      "recall_read",
      ...assetResearch,
    ].includes(String(command.kind))
  );
}

type Lookup = ToolRead & { usedLocation?: boolean; usedHome?: boolean };
async function research(scope: Scope, command: Command, turn: Turn, prior: ToolSource[]): Promise<Lookup> {
  if (
    (!turn.allow_weather && command.kind === "weather") ||
    (!turn.allow_location && command.kind === "location")
  )
    return { sources: [], outcome: "disabled", message: "This lookup is off for this profile." };
  if (!turn.allow_web && (command.kind === "search" || command.kind === "read")) {
    return { sources: [], outcome: "disabled", message: "Web search is turned off for this profile." };
  }
  try {
    if (command.kind === "search" && familySafeText(command.query, 256)) return await searchWeb(command.query);
    if (command.kind === "location") {
      const home = command.locationMode === "home";
      const place = await turnWeatherLocation(scope, turn, home);
      const message = locationReply(place, home, turn.voice);
      return {
        sources: [],
        message,
        usedLocation: place?.origin === "browser location",
        usedHome: !!place && place.origin !== "browser location",
        finalAnswer: command.forContext === true ? undefined : message,
      };
    }
    if (
      command.kind === "weather" &&
      (command.city == null || (typeof command.city === "string" && command.city.length <= 120))
    ) {
      const city = String(command.city ?? "").trim();
      const place = city ? null : await turnWeatherLocation(scope, turn, command.locationMode === "home");
      const usedLocation = place?.origin === "browser location";
      if (place) {
        // Resolving a nearby place can take several seconds. Check again
        // before sending coordinates to the forecast service.
        const live = await transaction((client) => liveTurn(client, scope));
        if (
          !live?.allow_weather ||
          (usedLocation && (!live.allow_location || !live.use_current_location)) ||
          live.access_epoch !== turn.access_epoch ||
          live.location_revision !== turn.location_revision
        )
          return { sources: [], outcome: "disabled", message: "Location access changed during the lookup." };
      }
      const forecast = await forecastWeather(city, place ?? null, turn.weather_units);
      if (place?.origin === "saved home fallback")
        forecast.message = [
          forecast.message,
          "This forecast uses the saved home location. Identify it as the home forecast.",
        ]
          .filter(Boolean)
          .join(" ");
      return { ...forecast, usedLocation, usedHome: !!place && !usedLocation };
    }
    if (command.kind === "read") {
      const source = prior.find((s) => s.url === command.url) ?? suppliedSource(turn.question, command.url);
      if (source)
        return await readWebSource(
          source,
          turn.origin_turn_id ? 16000 : undefined,
          turn.origin_turn_id ? "project" : "default",
        );
      if (turn.origin_turn_id) {
        const linked = linkedProjectSource(turn.tool_sources, command.url);
        if (linked) return await readWebSource(linked, 16000, "project_link");
        const mentioned = prior.map((s) => suppliedSource(s.excerpt, command.url)).find(Boolean);
        if (mentioned) return await readWebSource(mentioned, 16000, "project");
      }
    }
  } catch {
    return {
      sources: [],
      outcome: "unavailable",
      message: "The lookup is unavailable right now.",
    };
  }
  return { sources: [], message: "No matching source. Ask what they would like to look up." };
}

async function queuePdf(
  client: PoolClient,
  scope: Scope,
  save: Save,
  body: string,
  itemId: string,
  original?: AssetRef,
) {
  await client.query(
    `INSERT INTO family_items(profile_id,kind,title,body,status,origin,job_input,id,edit_request,worker_version)
     VALUES($1,'pdf',$2,$3,'pending',$4,$5,$6,$7,$8)`,
    [
      scope.profileId,
      save.title,
      body,
      save.prompt ? "generated" : null,
      save.prompt ?? null,
      itemId,
      original ? JSON.stringify({ kind: "photo_pdf", ref: original }) : null,
      original ? 3 : 1,
    ],
  );
}

async function writeArtifact(
  client: PoolClient,
  scope: Scope,
  save: Save,
  artifactId = scope.id,
  original?: AssetRef,
  revision?: { ref: AssetRef; root: AssetRef },
) {
  switch (save.kind) {
    case "recipe":
    case "note":
      const existing = save.reference?.itemId;
      const itemId =
        existing ??
        (
          await client.query<{ id: string }>(
            `INSERT INTO family_items(profile_id,kind,title,body,note_source_turn_id,version_parent,version_root)
         VALUES($1,'note',$2,$3,$4,$5,$6) RETURNING id`,
            [
              scope.profileId,
              save.title,
              save.kind === "recipe" ? save.text.slice(save.title.length).trim() : save.text,
              save.reference?.sourceId ?? null,
              revision?.ref ?? null,
              revision?.root ?? null,
            ],
          )
        ).rows[0].id;
      await client.query("UPDATE turns SET note_item_id=$2 WHERE id=$1 AND profile_id=$3", [
        scope.id,
        itemId,
        scope.profileId,
      ]);
      if (existing) return `“${save.title}” is already in your Saved items.`;
      if (save.kind === "recipe") {
        if (save.printable)
          await queuePdf(client, scope, save, save.text.slice(save.title.length).trim(), artifactId, original);
        return save.text + "\n\n" + (save.printable ? printableRecipeFooter : recipeFooter);
      }
      return `I saved your note, “${save.title}.”`;
    case "pdf":
      await queuePdf(client, scope, save, save.text, artifactId, original);
      return mediaReceipts.pdf;
    case "image":
      await client.query(
        `INSERT INTO family_items(profile_id,kind,title,status,origin,job_input,id)
        VALUES($1,'image',$2,'pending',$3,$4,$5)`,
        [scope.profileId, save.title, save.origin, save.text, artifactId],
      );
      return mediaReceipts.image;
  }
}

export const brokerReply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function applyFamilyDecision(
  scope: Scope,
  action: "research" | "answer" | "project_tool",
  command: Command,
  signal?: AbortSignal,
  review?: {
    publishedText(scope: Scope, revision: number, text: string): Promise<string | { approvedStream: string }>;
  },
  projectSteering?: readonly string[],
  browserRead?: string,
  controls?: { format?: DocumentFormat; write?: DeviceWrite; projects?: readonly ProjectBinding[] },
) {
  signal?.throwIfAborted();
  const { format, write } = action === "answer" ? (controls ?? {}) : {};
  const { id, profileId } = scope;
  if (command.kind === "generate_image" || command.kind === "find_image")
    command = { ...command, origin: command.kind === "generate_image" ? "generated" : "web", kind: "image" };
  if (
    action === "project_tool" &&
    ["project", "workspace", "device_alert", "say", "memory"].includes(String(command.kind))
  )
    return brokerReply(null, 400);
  if (action === "answer" && command.kind === "project") {
    if (command.operation === "restore" || (command.operation === "fork" && !command.brief)) {
      if (
        !isAssetRef(command.assetRef) ||
        command.threadId ||
        command.threadOnly ||
        command.answerOnly ||
        (command.operation === "restore" && command.newProject)
      )
        return brokerReply(null, 400);
      const result = await copyVersion(
        { scope, write },
        {
          profileId,
          requestId: id,
          ref: command.assetRef,
          operation: command.operation,
          title: typeof command.title === "string" ? command.title.trim() : undefined,
        },
        signal,
      );
      return brokerReply({ accepted: !!result }, result ? 200 : 409);
    }
    const images =
      command.output === "pdf" && !command.operation && !command.reviseAsset && format?.illustrate !== undefined
        ? format.illustrate
          ? "new"
          : format.useOriginal
            ? "original"
            : "none"
        : undefined;
    const accepted = await startReviewedProject(scope, command, signal, write, images, controls?.projects);
    return brokerReply({ accepted }, accepted ? 200 : 409);
  }
  if (command.kind === "cancel_media") {
    const reply = command.replyId;
    if (action !== "answer" || typeof reply !== "string" || !uuid.test(reply)) return brokerReply(null, 400);
    await write?.claim(signal);
    return transaction(async (client) => {
      signal?.throwIfAborted();
      const turn = await liveTurn(client, scope);
      if (!turn || turn.private_google || turn.origin_turn_id || turn.read_only) return brokerReply(null, 409);
      const kind = await stopMedia(client, profileId, turn.conversation_id, reply);
      const answer = kind
        ? "I stopped working on that " + (kind === "image" ? "image." : "PDF.")
        : "That’s no longer in progress. I haven’t removed anything.";
      await client.query(
        `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp()
        WHERE id=$1`,
        [id, answer],
      );
      return brokerReply({ accepted: true });
    });
  }
  // A memory request is a completed interaction, not a synchronous model
  // review. Record only the intent and target alongside the normal reply.
  if (action === "answer" && command.kind === "memory") {
    await write?.claim(signal);
    return transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      if (!turn || turn.private_google || turn.origin_turn_id || command.source === "automatic")
        return brokerReply(null, 409);
      const remove = command.operation === "remove";
      const target =
        typeof command.replaces === "string" && uuid.test(command.replaces) ? command.replaces : undefined;
      const version =
        target &&
        (
          await client.query("SELECT version FROM sammy_recall_memories WHERE profile_id=$1 AND id=$2", [
            profileId,
            target,
          ])
        ).rows[0]?.version;
      // A history lookup is evidence of what was once said. It cannot be
      // the source of a new save, even if a decision requests one.
      const historicalSave = !remove && turn.memory_excluded;
      const valid =
        turn.memory_enabled && !historicalSave && ((!remove && command.replaces === undefined) || version);
      const request: MemoryRequest | null = valid
        ? { operation: remove ? "remove" : "save", target, version }
        : null;
      const answer = !turn.memory_enabled
        ? "Memory is turned off for this profile."
        : historicalSave
          ? "I didn’t save anything from that history search."
          : !request
            ? "Which memory did you mean?"
            : "I’ll check that memory change and update this message in chat.";
      signal?.throwIfAborted();
      await client.query(
        `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
        answered_at=clock_timestamp(),memory_request=$3,memory_done=$4 WHERE id=$1`,
        [id, answer, request, !request],
      );
      return brokerReply({ accepted: true });
    });
  }
  if (command.kind === "google_action" || command.kind === "google_result") {
    const read = command.kind === "google_action" && isGoogleFileRead(command.tool);
    if (action === "research" && command.kind === "google_action" && !read) return brokerReply(null, 400);
    const run = (readId?: string) =>
      transaction(async (client) => {
        const turn = await liveTurn(client, scope);
        if (!turn || turn.reply_withdrawn_at || (turn.origin_turn_id && !turn.allow_workspace))
          return brokerReply(null, 409);
        signal?.throwIfAborted();
        if (action === "project_tool" || turn.origin_turn_id) {
          if (
            !turn.allow_workspace ||
            !turn.origin_turn_id ||
            !projectSteering ||
            (
              await client.query(
                "SELECT 1 FROM turns WHERE steers_turn_id=$1 AND (NOT(id=ANY($2::uuid[])) OR google_member_id IS DISTINCT FROM $3) LIMIT 1",
                [id, projectSteering, turn.google_member_id ?? null],
              )
            ).rowCount
          )
            return brokerReply(null, 409);
        }
        if (read && (turn.voice || action === "answer")) return brokerReply(null, 409);
        if (command.kind === "google_result" || readId) {
          const result = !turn.voice
            ? await googleActionResult(
                client,
                profileId,
                turn,
                readId ?? command.actionId,
                readId ? id : undefined,
              )
            : null;
          if (result?.data) await client.query("UPDATE turns SET private_google=true WHERE id=$1", [id]);
          const reading = {
            sources: [],
            privateGoogle: Boolean(result?.data),
            message:
              readId && !result?.data
                ? "Google couldn’t read that file or search. Check the connection and file access. No approval is pending."
                : result
                  ? JSON.stringify(result)
                  : "No approved Google result is available in this conversation.",
            ...(result?.data && !readId && { googleResultId: command.actionId, googleFileLinks: result.links }),
          };
          await saveBrowserTurnRead(client, id, browserRead, reading);
          return brokerReply(reading);
        }
        const requested = await requestGoogleAction(client, profileId, id, turn, command);
        if (read) {
          if (requested.googleRead && turn.google_member_id)
            return { id: requested.googleRead, member: turn.google_member_id, dispatch: requested.dispatch };
          const reading = { sources: [], message: requested.message };
          await saveBrowserTurnRead(client, id, browserRead, reading);
          return brokerReply(reading);
        }
        if (action === "project_tool") return brokerReply(requested);
        if (requested.googleFileWriteError && review && !turn.voice) return brokerReply(requested, 422);
        const message = requested.message;
        await client.query(
          `UPDATE turns SET status='complete',answer=$2,family_display_answer=$3,answered_at=clock_timestamp()
        WHERE id=$1 AND profile_id=$4`,
          [
            id,
            turn.voice && requested.googleChatApproval ? "Review this request in chat." : message,
            message,
            profileId,
          ],
        );
        return brokerReply({ accepted: true });
      });
    const prepared = await run();
    if (prepared instanceof Response) return prepared;
    // Release the turn lock while the gateway runs. Recheck the live turn,
    // project instructions, service and account before exposing any result.
    if (prepared.dispatch) await dispatchGoogleAction(profileId, prepared.member, prepared.id);
    const result = await run(prepared.id);
    return result instanceof Response ? result : brokerReply(null, 409);
  }
  if (command.kind === "edit_photo" || command.kind === "edit_pdf") {
    await write?.claim(signal);
    const accepted = action === "answer" && (await queueAssetEdit(scope, command, signal));
    return brokerReply({ accepted }, accepted ? 200 : 409);
  }
  if (assetResearch.includes(String(command.kind))) {
    const inspection = await transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      if (
        !turn ||
        turn.private_google ||
        turn.origin_turn_id ||
        action !== "research" ||
        (!turn.allow_workspace && !turn.allow_images)
      )
        return;
      const budget = await client.query(
        "UPDATE turns SET research_calls=research_calls+1 WHERE id=$1 AND research_calls<8",
        [id],
      );
      if (budget.rowCount)
        return {
          found: await locateAssets(client, scope, turn, command),
          epoch: turn.access_epoch,
          workspace: turn.allow_workspace,
        };
    });
    if (!inspection) return brokerReply(null, 409);
    const { found, epoch, workspace } = inspection;
    // A file can take time to download or render. The result and any external
    // visual review both need the original grant, including after off/on.
    const permitted = (live: Turn | null) =>
      Boolean(
        live &&
        !live.private_google &&
        live.access_epoch === epoch &&
        (found.source
          ? canUseAsset(live, found.source.kind)
          : workspace
            ? live.allow_workspace
            : live.allow_images),
      );
    const beforeReview = () => transaction(async (client) => permitted(await liveTurn(client, scope)));
    let result;
    try {
      result =
        found.source && found.area
          ? await describeAsset(found.source, found.area, command.page, command.visual, signal, beforeReview)
          : found;
    } catch {
      result = { message: "I couldn’t inspect that file right now." };
    }
    return transaction(async (client) => {
      const live = await liveTurn(client, scope);
      if (!live || live.private_google) return brokerReply(null, 409);
      signal?.throwIfAborted();
      if (!permitted(live)) {
        const disabled: ToolRead = {
          sources: [],
          outcome: "disabled",
          message: "Access changed while I was checking that item.",
        };
        await saveBrowserTurnRead(client, id, browserRead, disabled);
        return brokerReply(disabled);
      }
      const original =
        found.source &&
        (await findAsset(
          client,
          { profileId, revision: live.context_revision, turnId: id, selectedRef: live.asset_ref },
          found.source.ref,
        ));
      const reading = {
        sources: [],
        ...(found.source && !original ? { message: "The original file is no longer available." } : result),
      };
      const assets = original ? [original] : (found.assets ?? found.versions ?? []);
      await saveBrowserTurnRead(client, id, browserRead, reading, browserAssetAccess(assets));
      return brokerReply(reading);
    });
  }
  if (command.kind === "recall_search" || command.kind === "recall_read") {
    return transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      if (!turn || turn.private_google || turn.origin_turn_id || action !== "research")
        return brokerReply(null, 409);
      const historical =
        command.scope === "history" || command.record === "member" || command.record === "speech";
      const budget = await client.query(
        "UPDATE turns SET research_calls=research_calls+1,memory_excluded=memory_excluded OR $2 WHERE id=$1 AND research_calls<8",
        [id, historical],
      );
      if (!budget.rowCount) return brokerReply(null, 409);
      const items =
        command.kind === "recall_search"
          ? await searchRecall(client, profileId, turn, command)
          : [await readRecall(client, profileId, turn, command)].filter((item) => item !== undefined);
      const result = {
        sources: [],
        recall: items,
        recallRead: command.kind === "recall_read",
        message:
          command.scope === "games"
            ? items.length
              ? "Matching games. Each ID is its project threadId."
              : "No matching available game."
            : historical
              ? historyGuidance(!!items.length)
              : items.length
                ? "Relevant records from this profile."
                : "No matches in this scope.",
      };
      await saveBrowserTurnRead(client, id, browserRead, result);
      return brokerReply(result);
    });
  }
  const partial = action === "project_tool";
  const projectSave = partial && ["note", "recipe", "pdf"].includes(String(command.kind));
  // A changed quotation for the same action must reuse its receipt. Preserve
  // keys for work already accepted by older workers.
  const key = partial
    ? createHash("sha256")
        .update(
          JSON.stringify(
            command,
            Object.keys(command)
              .filter((field) => !projectSave || field !== "saveRequest")
              .sort(),
          ),
        )
        .digest("hex")
    : undefined;
  // A later explicit instruction can authorize a previously declined item.
  // A successful receipt, however, survives steering and worker restarts.
  const failureKey = projectSave
    ? createHash("sha256")
        .update(JSON.stringify([key, projectSteering ?? []]))
        .digest("hex")
    : key;
  const byReference = command.kind === "note" && ("replyId" in command || "excerpt" in command);
  const before = await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    if (!turn || (turn.private_google && (action !== "answer" || command.kind !== "say"))) return null;
    if (action === "project_tool" && (!turn.allow_workspace || !turn.origin_turn_id)) return null;
    let spendingLimit = false;
    let lookupKey: string | undefined;
    let priorLookup: ToolRead | undefined;
    if (action === "research") {
      if (turn.origin_turn_id && !turn.allow_workspace) return null;
      if (turn.origin_turn_id && turn.allow_web && (command.kind === "search" || command.kind === "read")) {
        const subject = command.kind === "search" ? command.query : command.url;
        lookupKey = createHash("sha256")
          .update(JSON.stringify([command.kind, subject]))
          .digest("hex");
        await client.query(workspaceWorkerScope);
        const {
          rows: [prior],
        } = await client.query(
          "SELECT web_requests->$3 AS result FROM workspace_jobs WHERE turn_id=$1 AND profile_id=$2 AND web_requests ? $3",
          [id, profileId, lookupKey],
        );
        if (prior)
          priorLookup = prior.result ?? {
            sources: [],
            message: "The previous lookup was interrupted before a result was saved. Try another source.",
          };
      }
      if (!priorLookup) {
        // A project's own web_requests reserve its lookups below. Foreground
        // turns need an explicit marker while the network request is in flight.
        const web =
          !turn.origin_turn_id && turn.allow_web && (command.kind === "search" || command.kind === "read");
        const budget = await client.query(
          `UPDATE turns SET research_calls=research_calls+1,
            checkpoint_web=CASE WHEN $3 THEN true ELSE checkpoint_web END
           WHERE id=$1 AND research_calls<$2`,
          [id, turn.origin_turn_id ? 48 : 8, web],
        );
        if (!budget.rowCount) return null;
        if (lookupKey) {
          spendingLimit = !(await reserveProjectSpend(client, id, "web"));
          if (!spendingLimit)
            await client.query(
              "UPDATE workspace_jobs SET web_requests=jsonb_set(web_requests,ARRAY[$3::text],'null') WHERE turn_id=$1 AND profile_id=$2",
              [id, profileId, lookupKey],
            );
        }
      }
    }
    const recent = await client.query<{ question: string }>(
      `SELECT coalesce(family_display_question,question) AS question FROM turns WHERE profile_id=$1 AND conversation_id=$2
      AND context_revision=$3 AND project_discussion_for IS NULL AND status='complete' AND NOT private_google AND reply_withdrawn_at IS NULL ORDER BY created_at DESC LIMIT 2`,
      [profileId, turn.conversation_id, turn.context_revision],
    );
    const steering =
      projectSave && projectSteering?.length
        ? (
            await client.query<{ question: string }>(
              `SELECT question FROM turns WHERE steers_turn_id=$1 AND profile_id=$2 AND context_revision=$3
         AND id=ANY($4::uuid[]) AND NOT private_google AND reply_withdrawn_at IS NULL
       ORDER BY created_at,id`,
              [id, profileId, turn.context_revision, projectSteering],
            )
          ).rows.map((row) => row.question)
        : [];
    return {
      turn,
      steering,
      spendingLimit,
      lookupKey,
      priorLookup,
      reference:
        byReference && command.text === undefined && profileToolAvailability(turn.services).notes
          ? await resolveNoteReference(client, profileId, turn, command)
          : null,
      prior: action === "research" ? await sources(client, scope, turn) : [],
      recent: recent.rows.reverse().map((r) => r.question),
    };
  });
  if (!before || (review && before.turn.conversation_mode !== "managed")) return brokerReply(null, 409);
  // The saved item and receipt commit together. A restarted worker can use
  // that receipt before repeating review or attempting the action again.
  const receipt =
    key && before.turn.tool_outcomes.find((result) => result.key === key || result.key === failureKey);
  if (receipt) return brokerReply({ message: receipt.outcome });
  const separateRequest =
    projectSave && saveQuote(command.saveRequest, [before.turn.question, ...before.steering]);
  if (projectSave && !separateRequest)
    return brokerReply({
      error:
        "Nothing saved. Make the project file in /workspace/files and use submit_result. Only for an explicitly requested separate Saved item, quote the member’s words in saveRequest.",
    });
  if (action === "research") {
    if (before.priorLookup) return brokerReply(before.priorLookup);
    signal?.throwIfAborted();
    const { usedLocation, usedHome, ...found }: Lookup = before.spendingLimit
      ? { sources: [], message: "The project reached its spending limit for web lookups." }
      : await research(scope, command, before.turn, before.prior);
    return transaction(async (client) => {
      const live = await liveTurn(client, scope);
      if (!live) return brokerReply(null, 409);
      signal?.throwIfAborted();
      const external = ["search", "read", "weather", "location", "google_result"].includes(
        String(command.kind),
      );
      if (
        (external && before.turn.access_epoch !== live.access_epoch) ||
        ((command.kind === "search" || command.kind === "read") && !live.allow_web) ||
        (command.kind === "weather" && !live.allow_weather) ||
        ((usedLocation || usedHome) && before.turn.location_revision !== live.location_revision) ||
        (usedLocation && (!live.allow_location || !live.use_current_location)) ||
        (command.kind === "location" && !live.allow_location) ||
        (command.kind === "google_result" && !live.allow_google)
      ) {
        const message = "This lookup stopped because access is off or has changed.";
        await client.query("UPDATE turns SET tool_outcomes=tool_outcomes||$2::jsonb WHERE id=$1", [
          id,
          JSON.stringify([{ tool: command.kind, outcome: message }]),
        ]);
        const disabled: ToolRead = { sources: [], outcome: "disabled", message };
        await saveBrowserTurnRead(client, id, browserRead, disabled);
        return brokerReply(disabled);
      }
      if (before.lookupKey && !before.spendingLimit) {
        await client.query(workspaceWorkerScope);
        await client.query(
          "UPDATE workspace_jobs SET web_requests=jsonb_set(web_requests,ARRAY[$3::text],$4::jsonb) WHERE turn_id=$1 AND profile_id=$2",
          [id, profileId, before.lookupKey, JSON.stringify(found)],
        );
      }
      const combined = mergeToolSources(found.sources, live.tool_sources, live.origin_turn_id ? 40 : 8);
      const outcome = found.sources.length ? "sources returned" : (found.message ?? "no usable result");
      await client.query(
        "UPDATE turns SET tool_sources=$2::jsonb,tool_outcomes=tool_outcomes||$3::jsonb WHERE id=$1",
        [id, JSON.stringify(combined), JSON.stringify([{ tool: command.kind, outcome }])],
      );
      await saveBrowserTurnRead(
        client,
        id,
        browserRead,
        found,
        found.outcome === "disabled"
          ? []
          : [
              ...(command.kind === "weather" ? ["weather" as const] : []),
              ...(usedLocation || command.kind === "location" ? ["location" as const] : []),
              ...(usedHome ? ["saved_home" as const] : []),
            ],
      );
      return brokerReply(found);
    });
  }
  if (command.kind === "device_alert") {
    await write?.claim(signal);
    return transaction(async (client) => {
      const live = await liveTurn(client, scope);
      if (!live) return brokerReply(null, 409);
      const { answer, scheduleChanged } =
        live.voice && live.device_alerts
          ? await deviceAlert(client, scope, command)
          : {
              answer: "Ask me on a paired handheld device that supports alarms and timers.",
              scheduleChanged: false,
            };
      await client.query(
        "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp() WHERE id=$1",
        [id, answer],
      );
      return brokerReply({ accepted: true, scheduleChanged });
    });
  }
  const proposedAnswer = isFamilyAnswer(command.text) && command.kind === "say" ? command.text.trim() : "";
  let answer = proposedAnswer;
  let approvedStream: string | undefined;
  if (answer && before.turn.conversation_mode === "managed") {
    const published = review
      ? await review.publishedText(scope, before.turn.context_revision, answer)
      : await familyPublicationText(answer, profileId, signal, undefined, scope.id);
    // The final stream review may be unavailable even when we display the
    // original answer. A fallback or a visible preview proves no approval.
    if (typeof published === "string") answer = published;
    else answer = approvedStream = published.approvedStream;
  }
  let save: Save | null = before.reference
    ? { kind: "note", title: before.reference.title, text: before.reference.text, reference: before.reference }
    : byReference
      ? null
      : artifact(command, before.turn, profileToolAvailability(before.turn.services), partial, format);
  if (command.kind !== "say") {
    if (
      !before.turn.allow_workspace &&
      (command.kind === "pdf" ||
        (command.kind === "recipe" && printableRecipe(command.printable, partial, format?.printable)))
    )
      answer = "Parental controls have turned off file creation.";
    else if (
      command.kind === "image" &&
      (command.origin === "web" ? !before.turn.allow_web : !before.turn.allow_images)
    )
      answer = "This capability is turned off for this profile.";
    else if (command.kind === "note" && !save) answer = "Which reply or passage would you like me to save?";
    else if (!save)
      answer = "I couldn’t save that item. Check the available tools or tell me what you’d like to keep.";
    else
      try {
        const approved = await appropriateToSave(
          {
            artifact: {
              ...save,
              reference: undefined,
              ...(format?.useOriginal && { includeSelectedPhoto: true }),
            },
            sourceQuestion: save.reference?.sourceQuestion,
            question: before.turn.question,
            recentUserMessages: before.recent,
            ...(separateRequest && {
              separateRequest,
              projectOutput: before.turn.requested_output,
              steering: before.steering,
            }),
            ...(save.kind === "recipe" && save.printable && { separateRequest: command.alsoSaveNote }),
          },
          undefined,
          profileId,
          signal,
          scope.id,
        );
        if (!approved) {
          save = null;
          answer = "I can’t save that one. Would you like to try something else?";
        }
      } catch {
        save = null;
        answer = "I couldn’t finish checking that item, so it hasn’t been saved.";
      }
  }
  if (!answer && !save) return brokerReply(null, 400);
  if (save) await write?.claim(signal);
  const result = await transaction(async (client) => {
    const live = await liveTurn(client, scope);
    if (!live || (live.private_google && (action !== "answer" || command.kind !== "say")))
      return brokerReply(null, 409);
    signal?.throwIfAborted();
    if (
      live.conversation_mode !== before.turn.conversation_mode ||
      live.context_revision !== before.turn.context_revision
    )
      return brokerReply(null, 409);
    if (save?.reference) {
      const current = await resolveNoteReference(client, profileId, live, command);
      if (
        !current ||
        (save.reference.itemId && current.itemId !== save.reference.itemId) ||
        current.title !== save.title ||
        current.text !== save.text
      ) {
        save = null;
        answer = "That note changed before I could finish. Which version would you like to keep?";
      } else {
        save.reference = current;
      }
    }
    const existing =
      key && live.tool_outcomes.find((receipt) => receipt.key === key || receipt.key === failureKey);
    if (existing) return brokerReply({ message: existing.outcome });
    if (partial && (!live.allow_workspace || !live.origin_turn_id)) return brokerReply(null, 409);
    if (
      partial &&
      projectSteering &&
      (
        await client.query("SELECT 1 FROM turns WHERE steers_turn_id=$1 AND NOT(id=ANY($2::uuid[])) LIMIT 1", [
          scope.id,
          projectSteering,
        ])
      ).rowCount
    )
      return brokerReply(null, 409);
    const denied = save && mediaDenied(save, before.turn, live);
    if (denied) {
      save = null;
      answer = denied;
    }
    if (partial && save?.prompt) {
      save = null;
      answer =
        "Use the project illustrator for original artwork, then compose the requested file on the computer.";
    }
    const artifactId = partial ? randomUUID() : scope.id;
    let original: AssetRef | undefined;
    if (save && format?.useOriginal && (save.kind === "pdf" || save.printable)) {
      const ref = live.asset_ref;
      const asset =
        ref &&
        live.allow_images &&
        ref === before.turn.asset_ref &&
        (!command.assetRef || command.assetRef === ref) &&
        (await findAsset(
          client,
          { ...scope, revision: live.context_revision, turnId: id, selectedRef: ref },
          ref,
        ));
      if (!asset || asset.kind !== "image") {
        save = null;
        answer = "I couldn’t open the selected photo. Please select it again.";
      } else original = asset.ref;
    }
    let revision;
    if (save && !partial && (save.kind === "note" || save.kind === "recipe") && command.assetRef != null) {
      const ref = command.assetRef;
      const prior =
        isAssetRef(ref) &&
        (!live.asset_ref || live.asset_ref === ref) &&
        !save.reference &&
        (await findAsset(
          client,
          { ...scope, revision: live.context_revision, selectedRef: live.asset_ref },
          ref,
        ));
      if (!prior || prior.kind !== "note") {
        save = null;
        answer = "Choose the saved note you want to update.";
      } else revision = prior;
    }
    if (save) answer = await writeArtifact(client, scope, save, artifactId, original, revision);
    const media = save?.kind === "pdf" || save?.kind === "image" || (save?.kind === "recipe" && save.printable);
    if (command.kind !== "say")
      await client.query("UPDATE turns SET tool_outcomes=tool_outcomes||$2::jsonb WHERE id=$1", [
        id,
        JSON.stringify([
          {
            tool: command.kind,
            key: save ? key : failureKey,
            artifactId: media ? artifactId : undefined,
            outcome: answer.slice(0, 400),
          },
        ]),
      ]);
    if (partial) return brokerReply({ message: answer });
    await client.query(
      `UPDATE turns SET status='complete',answer=$2,family_display_answer=CASE WHEN $3 THEN $2 END,
        web_reply_approved=$4 AND NOT voice_note AND voice_attempt_id IS NULL AND NOT private_google,
        answered_at=clock_timestamp() WHERE id=$1`,
      [
        id,
        answer,
        live.conversation_mode === "managed",
        !live.voice &&
          approvedStream !== undefined &&
          approvedStream === proposedAnswer &&
          answer === approvedStream,
      ],
    );
    return brokerReply({ accepted: true });
  });
  return result;
}

// A direct location lookup already has a member-facing answer. Commit it through
// the normal scoped answer path before another model step can discard the result.
export async function researchForReply(
  scope: Scope,
  command: Command,
  browser?: { execution: BrowserTurnExecution; key: string },
): Promise<ToolRead | null> {
  const signal = browser?.execution.signal;
  const lookup = async (): Promise<ToolRead> => {
    const response = await applyFamilyDecision(
      scope,
      "research",
      command,
      signal,
      undefined,
      undefined,
      browser?.key,
    );
    if (!response.ok) throw new Error("Research unavailable");
    return response.json();
  };
  const found = browser ? await browser.execution.read(browser.key, lookup) : await lookup();
  if (!found) return null;
  signal?.throwIfAborted();
  // Failed reads are evidence for the next decision. Only the usual
  // action path may turn a request for research into a background job.
  if (found.finalAnswer === undefined) return found;
  const saved = await applyFamilyDecision(scope, "answer", { kind: "say", text: found.finalAnswer }, signal);
  if (!saved.ok) throw new Error("Expired turn");
  return null;
}
import { browserAssetAccess, saveBrowserTurnRead, type BrowserTurnExecution } from "./browser-turn-state";
