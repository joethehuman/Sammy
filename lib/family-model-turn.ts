import { asksForActDescription, explicitlyRequestsAdultMaterial } from "./family-publication-policy";
import { familyDecline } from "./family-publication";
import { reviewStreamingReply } from "./reply-review";
import { settleWithdrawal, withdrawReviewedReply } from "./withdrawn-reply";
import { PreparedFamilyReview } from "./prepared-family-review";
import { ConversationResearch, finishResearch } from "./conversation-research";
import { routeDeliverable } from "./project-routing";
import { startReviewedProject, retryCandidate, retryFailedProject } from "./project-threads";
import { transaction } from "./db";
import { directTurnScope } from "./agent-binding";
import { activePreferences } from "./owner-instructions";
import {
  sammyDecisionInstructions,
  familyContext,
  liveTurn,
  privateGoogleContext,
  type Scope,
} from "./family-context";
import { applyFamilyDecision, isFamilyCommand, isResearchDecision, researchForReply } from "./family-broker";
import { hasProjectCode } from "./project-code";
import { projectEvent } from "./project-trace";
import { RollingReplyReview, removedReply } from "./rolling-reply-review";
import { replyControllers, turnSettled } from "./turn-preview";
import { appendGoogleFileLinks } from "./google-file-links";
import { googleContinuationId } from "./google-workspace";
import type { ToolRead } from "./family-tools";
import { BrowserTurnDetached, type BrowserTurnExecution, type BrowserTurnProgress } from "./browser-turn-state";
import type { FamilyVoiceMarks } from "./family-voice-timing";

import { isFamilyAnswer } from "./family-policy";
import { RevisedSpeech, type SpokenDraft } from "./spoken-draft";
import type { HandheldInteraction } from "./sammy-interaction";
import type { TurnPlan } from "./handheld/turn-intent";
import { resolvedAlert } from "./handheld-action";
import { documentFormat } from "./work-intent";
import { SupersededDeviceWrite, type DeviceWrite } from "./device-write";

type VoiceOptions = {
  draft?: SpokenDraft;
  interaction?: HandheldInteraction;
  signal: AbortSignal;
  instructions?: string;
  deviceActions?: readonly string[];
  plan?: TurnPlan;
  replaced?: string;
  activeAlerts?: ("timer" | "alarm")[];
  write?: DeviceWrite;
  onAlert?(): void;
  takeDeviceAction(kind: unknown): boolean;
  prepareSpeech(text: string): void;
  preview?(text: string, final: boolean): void;
  reviewDeclined?(): void;
  timing?: FamilyVoiceMarks;
};

export async function runFamilyModelTurn(scope: Scope, voice?: VoiceOptions, browser?: BrowserTurnExecution) {
  if (scope.sessionId !== directTurnScope(scope.profileId)) return false;
  const claimed = await transaction(async (client) => {
    const turn = await liveTurn(client, scope, "conversation");
    if (!turn || turn.conversation_mode !== "managed" || (browser && (turn.voice || turn.origin_turn_id)))
      return;
    if (turn.reply_withdrawn_at) {
      await settleWithdrawal(client, scope.id);
      return { declined: true as const };
    }
    const claim = await client.query(
      "UPDATE turns SET input_sent_at=clock_timestamp(),context_at=clock_timestamp() WHERE id=$1 AND input_sent_at IS NULL",
      [scope.id],
    );
    if (!claim.rowCount && !browser) return;
    if (
      (turn.is_main || turn.project_discussion_for) &&
      !turn.workspace_turn &&
      explicitlyRequestsAdultMaterial(turn.question)
    ) {
      voice?.signal.throwIfAborted();
      if (voice?.draft) return { decline: turn.question, hidden: true };
      await client.query(
        "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,family_display_question=$3,answered_at=clock_timestamp() WHERE id=$1",
        [scope.id, familyDecline, "Message hidden by family controls."],
      );
      return { declined: true as const };
    }
    const create = async () => {
      const context = { ...(await familyContext(client, scope, turn)), isMain: turn.is_main };
      const retry =
        context.capabilities.project &&
        !context.projectRequest &&
        !context.selectedAsset &&
        !turn.project_discussion_for &&
        !turn.read_only
          ? await retryCandidate(client, scope)
          : undefined;
      if (retry)
        context.chatTools.retry_project =
          "Try again on the failed task" +
          (retry.title ? " “" + retry.title + "”" : "") +
          ". Only after a request to retry it unchanged.";
      // Persist the accepted text with the browser job. Reclaimed work
      // must not silently pick up a different owner revision.
      const preferences = await activePreferences(client);
      return {
        context,
        retry,
        instructions: await sammyDecisionInstructions(preferences),
        instructionVersions: [preferences.shared_version, preferences.personal_version],
      };
    };
    const initial = browser ? await browser.context(client, create) : { ...(await create()), progress: null };
    if (
      asksForActDescription(
        turn.question,
        initial.context.history.map((row) => row.question),
      )
    ) {
      if (voice?.draft) return { decline: turn.question, hidden: false };
      voice?.signal.throwIfAborted();
      await client.query(
        "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=clock_timestamp() WHERE id=$1",
        [scope.id, familyDecline],
      );
      return { declined: true as const };
    }
    return {
      ...initial,
      discussion: Boolean(turn.read_only),
      revision: turn.context_revision,
      deadline: turn.deadline.getTime(),
    };
  });
  if (!claimed) return false;
  if (claimed.declined) return true;
  if (claimed.decline !== undefined && voice?.draft) {
    await voice.draft.accept(claimed.decline, voice.signal);
    return transaction(async (client) => {
      if (!(await liveTurn(client, scope))) return false;
      await client.query(
        `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
        family_display_question=CASE WHEN $3 THEN 'Message hidden by family controls.' ELSE family_display_question END,
        answered_at=clock_timestamp() WHERE id=$1`,
        [scope.id, familyDecline, claimed.hidden],
      );
      return true;
    });
  }
  if (!("context" in claimed)) return false;
  let { context } = claimed;
  const { revision, deadline, discussion } = claimed;

  const controller = new AbortController();
  const externalSignal = browser?.signal ?? voice?.signal;
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  const generation = new AbortController();
  const generationSignal = AbortSignal.any([signal, generation.signal]);
  const timing = voice?.timing;
  const questions = [...context.history.slice(-2).map((row) => row.question), context.question];
  const review = new PreparedFamilyReview(
    scope,
    revision,
    signal,
    questions,
    timing
      ? (completedAt) => {
          timing.reviewAt = completedAt;
        }
      : undefined,
    browser && ((text, check) => browser.review(text, check)),
  );
  let rolling: RollingReplyReview | undefined;
  let withdrawn = false;
  async function writePreview(text: string | null) {
    await transaction(async (client) => {
      signal.throwIfAborted();
      const turn = await liveTurn(client, scope);
      if (
        !turn ||
        turn.reply_withdrawn_at ||
        turn.private_google ||
        turn.conversation_mode !== "managed" ||
        turn.context_revision !== revision
      )
        throw new BrowserTurnDetached();
      await client.query("UPDATE turns SET reply_preview=$2 WHERE id=$1", [scope.id, text]);
    });
    turnSettled.emit(scope.id);
  }
  function openReview() {
    const age = context.memberProfile?.age ?? context.memberProfile?.ageBand;
    const source = voice?.interaction === "device-call" ? "delegation" : context.voice ? "note" : "web";
    return new RollingReplyReview({
      signal,
      review: (text, checkSignal) =>
        reviewStreamingReply(text, scope.profileId, checkSignal, questions, scope.id, age),
      publish: async (text, final) => {
        await writePreview(text);
        // The follower can stop playback while the preview commit is in flight.
        if (!generationSignal.aborted) voice?.preview?.(text, final);
      },
      onDecline() {
        generation.abort();
        voice?.reviewDeclined?.();
      },
      withdraw: async (reply) => {
        await withdrawReviewedReply(scope, revision, reply, signal, source, age);
        withdrawn = true;
        controller.abort();
      },
    });
  }
  if (!context.voice) replyControllers.set(scope.id, controller);
  try {
    const effort = new ConversationResearch<ToolRead>(claimed.progress?.research);
    const observations = effort.observations;
    const instructions = claimed.instructions;
    let step = claimed.progress?.step ?? 0;
    let bootstrapped = claimed.progress?.bootstrapped ?? false;
    let pending = claimed.progress?.pending;
    // The acceptance snapshot predates a later transition to private context.
    // A pending public decision may already have received its private lookup
    // receipt. Replay that decision before advancing to the private step.
    if (claimed.progress?.privateGoogle || observations.some((result) => result.privateGoogle)) {
      const restricted = await privateGoogleContext(scope);
      if (!restricted) throw new Error("Private conversation context expired");
      context = restricted;
    }
    const continuation =
      !discussion &&
      (context.privateGoogle || context.chatTools.google_result) &&
      googleContinuationId(context.question);
    const persist = () =>
      browser?.save({
        step,
        bootstrapped,
        privateGoogle: context.privateGoogle,
        research: effort.snapshot(),
        pending,
      });
    const next = () => {
      step++;
      pending = undefined;
      return persist();
    };
    const lookup = (command: Record<string, unknown>, key: string) =>
      researchForReply(scope, command, browser && { execution: browser, key });
    if (!bootstrapped && continuation) {
      const command = { kind: "google_result", actionId: continuation };
      effort.attempt(command);
      const result = await lookup(command, "continuation");
      if (!result) return true;
      observations.push(result);
      if (result.privateGoogle) {
        const restricted = await privateGoogleContext(scope);
        if (!restricted) return true;
        context = restricted;
      }
    }
    if (!bootstrapped) {
      bootstrapped = true;
      await persist();
    }
    for (;;) {
      signal.throwIfAborted();
      const privateGoogle = context.privateGoogle;
      if (!privateGoogle && observations.some((result) => result.privateGoogle))
        throw new Error("Private observation requires private conversation context");
      const finishing = pending?.finishing ?? effort.finish;
      if (browser && !pending) {
        pending = { finishing };
        await persist();
      }
      const guide =
        privateGoogle && finishing
          ? instructions + "\nAnswer now from the available private results. Do not request more lookups."
          : finishing
            ? instructions + "\n" + finishResearch
            : instructions;
      const conversation = voice
        ? {
            ...context,
            activeAlerts: voice.activeAlerts,
            ...(voice.replaced && { supersededRequest: voice.replaced }),
          }
        : context;
      const user = {
        finishResearch: finishing,
        conversation,
        research: observations,
        handheldInteraction: voice?.interaction,
      };
      let decision: Record<string, unknown>;
      const { managedPrimaryDecision } = await import("./managed-primary");
      const canStream =
        voice?.interaction !== "device-call" && !context.projectRequest && !privateGoogle && !voice?.draft;
      // Code blocks affect presentation only. A chat answer cannot authorize
      // a project, even when there is no secondary work check.
      const codeEnabled = conversation.capabilities.project && !privateGoogle;
      const withholdCode = (text: string) => (context.voice || !codeEnabled) && hasProjectCode(text);
      if (canStream) rolling = openReview();
      const resetPreview = async () => {
        const previous = rolling;
        if (!previous) return;
        await previous.discard();
        await writePreview(null);
        rolling = openReview();
      };
      // A new alert may have appeared between classification and admission.
      const conflict = voice?.activeAlerts?.length;
      const direct =
        voice?.plan?.kind === "timer" && !voice.draft && !conflict
          ? resolvedAlert(conversation, voice?.plan)
          : undefined;
      decision =
        pending?.decision ??
        direct ??
        (await managedPrimaryDecision(
          scope,
          step,
          guide,
          user,
          generationSignal,
          {
            deadline,
            instructions: voice?.instructions,
            deviceActions: voice?.deviceActions,
            preview: canStream
              ? (text) => {
                  if (!withholdCode(text)) rolling?.append(text);
                }
              : undefined,
            resetPreview: canStream ? resetPreview : undefined,
            prepareReply(text) {
              if (voice?.interaction === "device-call" || generationSignal.aborted || withholdCode(text))
                return;
              if (rolling) rolling.append(text);
              else review.prepare(text);
              voice?.prepareSpeech(text);
            },
          },
          browser && ((key, input) => browser.input(key, input)),
        ));
      if (voice?.draft && decision.kind !== "say") await voice.draft.accept(context.question, signal);
      if (timing) timing.decisionAt = performance.now();
      if (!privateGoogle && voice?.takeDeviceAction(decision.kind)) return true;
      if (decision.kind === "say" && typeof decision.text === "string" && withholdCode(decision.text)) {
        decision = {
          kind: "say",
          text: codeEnabled
            ? "Ask me in the web app so I can show you the code there."
            : "I can share code in a project when projects are available.",
        };
      }
      // A final decision may propose a project, but another read cannot
      // expand the scope of the request. Keep the one matched recall read.
      const finishRecall =
        decision.kind === "recall_read" &&
        observations.some((result) => result.recall?.length) &&
        !observations.some((result) => result.recallRead);
      if (finishing && !finishRecall && isResearchDecision(decision))
        decision = { kind: "say", text: "I couldn’t finish the answer from those sources in this turn." };
      // The selected model has the conversation, permissions and tools.
      // Replay its typed choice without a second interpretation of the text.
      const format = pending?.format ?? documentFormat(decision);
      if (!discussion && !pending?.decision && !privateGoogle)
        decision = routeDeliverable(decision, context, format);
      // The durable admission, not a model choice or a cached proposal,
      // limits these turns to a conversational answer, including on replay.
      if (discussion && decision.kind !== "say") throw new Error("Project discussion cannot run tools");
      if (browser && !pending?.decision) {
        pending = {
          finishing,
          decision,
          format,
          allowLookup: !effort.finish,
        } satisfies BrowserTurnProgress["pending"];
        await persist();
      }
      if (decision.kind !== "say") {
        review.cancel();
        if (rolling) {
          const exposed = rolling.started;
          await rolling.discard();
          rolling = undefined;
          if (exposed) await writePreview(null);
        }
      }
      if (decision.kind === "private_context" && !privateGoogle && context.chatTools.private_context) {
        const restricted = await privateGoogleContext(scope, true);
        if (!restricted) throw new Error("Private conversation context expired");
        context = restricted;
        await next();
        continue;
      }
      if (
        decision.kind === "retry_project" &&
        !privateGoogle &&
        claimed.retry &&
        conversation.chatTools.retry_project
      ) {
        await voice?.write?.claim(signal);
        if (await transaction((client) => retryFailedProject(client, scope, claimed.retry))) return true;
        decision = { kind: "say", text: "That project changed, so I left it alone." };
      }
      if (privateGoogle && decision.kind !== "say" && decision.kind !== "google_action")
        decision = { kind: "say", text: "I couldn’t finish that with the available Google results." };
      if (decision.kind === "workspace" && context.capabilities.workspace) {
        return await startReviewedProject(scope, { useFiles: true }, signal, voice?.write);
      }
      const isLookup = isResearchDecision(decision);
      if (isLookup && !finishRecall && !finishing && !(pending?.allowLookup ?? !effort.finish)) {
        await next();
        continue;
      }
      if (!isLookup && decision.kind !== "say" && !isFamilyCommand(decision.kind))
        throw new Error("Invalid decision");
      if (isLookup && (!finishing || finishRecall)) {
        if (effort.attempt(decision)) {
          const found = await lookup(decision, `decision-${step}`);
          if (!found) return true;
          observations.push(found);
          if (found.privateGoogle) {
            const restricted = await privateGoogleContext(scope);
            if (!restricted) throw new Error("Private conversation context expired");
            context = restricted;
          }
        }
        await next();
        continue;
      }
      if (privateGoogle && decision.kind === "say" && typeof decision.text === "string") {
        decision.text = appendGoogleFileLinks(
          decision.text,
          observations.flatMap((result) => result.googleFileLinks ?? []),
        );
      }
      if (voice?.draft && !voice.draft.sealed) {
        if (decision.kind === "say" && isFamilyAnswer(decision.text))
          await review.publishedText(scope, revision, decision.text.trim());
        await voice.draft.accept(context.question, signal);
      }
      const streamingReview = rolling;
      const publication = streamingReview
        ? {
            async publishedText(_scope: Scope, _revision: number, text: string) {
              const verdict = await streamingReview.finish(text);
              if (timing) timing.reviewAt = performance.now();
              if (verdict === "allowed") return { approvedStream: text };
              return verdict === "declined" ? removedReply : text;
            },
          }
        : review;
      const response = await applyFamilyDecision(
        scope,
        "answer",
        decision,
        signal,
        publication,
        undefined,
        undefined,
        { format, write: voice?.write, projects: context.projects },
      );
      if (decision.kind === "google_action" && response.status === 422) {
        if (observations.some((result) => result.googleFileWriteError)) {
          return (
            await applyFamilyDecision(
              scope,
              "answer",
              { kind: "say", text: "I couldn’t prepare the Google file. Please ask me to try again." },
              signal,
            )
          ).ok;
        }
        const { message } = await response.json();
        observations.push({ sources: [], message, googleFileWriteError: true });
        await next();
        continue;
      }
      if (!response.ok) throw new Error("Turn decision rejected");
      if (
        decision.kind === "device_alert" &&
        voice?.onAlert &&
        (await response.json()).scheduleChanged === true
      )
        voice.onAlert();
      return true;
    }
  } catch (error) {
    if (rolling?.blocked) {
      try {
        await rolling.drain();
      } catch (deliveryError) {
        error = deliveryError;
      }
    }
    if (withdrawn) return true;
    if (error instanceof RevisedSpeech || error instanceof SupersededDeviceWrite) throw error;
    if (error instanceof BrowserTurnDetached || browser?.signal.aborted) return false;
    const reason = error instanceof Error ? error.name : "unknown";
    const status =
      error && typeof error === "object" && "status" in error && typeof error.status === "number"
        ? error.status
        : undefined;
    projectEvent("managed_primary_failed", { turnId: scope.id, reason, status });
    await transaction(async (client) => {
      if (await liveTurn(client, scope))
        await client.query(
          "UPDATE turns SET status='failed',tool_outcomes=tool_outcomes||$2::jsonb WHERE id=$1",
          [
            scope.id,
            JSON.stringify([
              { tool: "conversation", outcome: "The conversation service could not finish the reply." },
            ]),
          ],
        );
    });
    return false;
  } finally {
    rolling?.cancel();
    review?.cancel();
    replyControllers.delete(scope.id);
  }
}
