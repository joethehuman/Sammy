import { setTimeout as sleep } from "node:timers/promises";
import { usageEstimate } from "../lib/usage-pricing";
import { scopedDb } from "../lib/db-scope";
import { randomUUID } from "node:crypto";
import {
  DeviceCallAccessExpired,
  deviceContext,
  startDeviceCall,
  endDeviceCall,
  delegateDeviceCall,
  recordUnspokenAnswer,
  saveDeviceSpeech,
} from "../lib/device-conversation";
import { deviceContextChange } from "../lib/device-thread-context";
import { withPreferences, type ActivePreferences } from "../lib/instruction-preferences";
import { sammyPersonality } from "../lib/family-context";
import { reviewStreamingReply } from "../lib/reply-review";
import { RollingReplyReview } from "../lib/rolling-reply-review";
import { approved, callHistory, type TranscriptLine } from "./call-history";
import {
  currentRequest as matchesRequest,
  queueDecisions,
  queueSnapshot,
  resolveQueueEdit,
  type InFlight,
  type ReceiptKey,
} from "./call-queue";
import {
  checkDelayMs,
  followUpDelayMs,
  followUpMs,
  inputTailMs,
  microphoneDelayMs,
  quietWindow,
  segmentGapMs,
  settleMs,
  transcriptBoundary,
  watchdogAction,
  type QuietTail,
} from "./call-timing";
import { LiveReplyBuffer, type ReplyPacket, type WordTime } from "./live-reply-buffer";
import { connectLive, type Speaker } from "./sammy-live-provider";
import { liveStartup } from "../lib/handheld/live-startup";
import type { DeviceActionIO } from "./device-note";
import { noteSpeechReader, prepareNoteSpeech } from "./device-note-speech";
import {
  alertQuestion,
  durationQuestion,
  renderAlertQuestion,
  renderLaunchCue,
  renderProjectReceipt,
} from "./twenty-questions-voice";
import { timerStarted } from "../lib/device-alert";
import { simpleDuration } from "../lib/handheld/intent-questions";
import { spokenProjectReceipt } from "../lib/voice-turn";
import {
  boardGames,
  gameInvitation,
  type DeviceProgram,
  type GameContext,
  type GamePrompt,
} from "../lib/handheld/device-games";
import { spokenWords } from "../lib/handheld/spoken-request";
import { DeviceWrite, SupersededDeviceWrite } from "../lib/device-write";
import {
  intentTimeoutMs,
  pendingTimeoutMs,
  routeFor,
  understandTurn,
  type DeviceRequest,
  type TurnIntent,
  type TurnPlan,
  type TurnState,
} from "../lib/handheld/turn-intent";
import { questionsOff, roundFinished, type GameView } from "../lib/handheld/twenty-questions";
import { openAISpeech } from "../lib/openai-speech";
import { pcmLevels } from "./voice-levels";
import { openAIVoices } from "../lib/voice-presets";

// A stalled speaker can back up here only on peers that limit the amount
// of audio in flight. Keep the existing bound for older boards.
const legacyOutputBytes = 6 * 32_000;
const flowOutputBytes = 20 * 32_000;
type TurnCheck = {
  controller: AbortController;
  expedite?: () => void;
};
type PreparedVoice = ReturnType<typeof prepareNoteSpeech>;
type Reading = { script: string; audio: Promise<Buffer | null | undefined> };
type Segment = TranscriptLine & {
  endMs: number;
  replayQuestions?: boolean;
  farewell?: boolean;
  plan?: TurnPlan;
  write?: DeviceWrite;
  replaced?: string;
  revisedRequest?: boolean;
  previousService?: string;
  followUp?: string;
  timerPrompt?: boolean;
  quietTail?: QuietTail;
  stable?: boolean;
  changedAt?: number;
  lastWord?: WordTime;
  checking?: TurnCheck;
  held?: LiveReplyBuffer;
  suppressedMs?: number;
  speechDrained?: () => void;
  localReply?: boolean;
  localReceipt?: Segment;
  unspoken?: () => void;
  replyStartedAt?: number;
  answering?: string;
  earlyReply?: boolean;
  heardReply?: Segment;
  invitation?: ReturnType<typeof gameInvitation>;
  prompt?: { game: GamePrompt; state: "preparing" | "ready" | "heard"; question?: string };
  completesPrompt?: boolean;
  launch?: GameContext["replacing"];
  sounded?: boolean;
  startMs?: number;
  routed?: boolean;
  inFlight?: InFlight[];
  repeatOf?: InFlight;
  repeatingGame?: boolean;
  queued?: InFlight[];
  edit?: { id: string; action: DeviceRequest | "withdraw" | "clarify" };
  keepUnchanged?: boolean;
  delegation?: string;
  route?: DeviceRequest;
  settled?: boolean;
  responding?: boolean;
  previousAnswer?: Segment;
  final?: Promise<void>;
  writeTimer?: NodeJS.Timeout;
  settleTimer?: NodeJS.Timeout;
};

export function audible(pcm: Buffer, withinReply = false) {
  const blockBytes = withinReply ? 320 : pcm.length;
  for (let start = 0; start < pcm.length; start += blockBytes) {
    const end = Math.min(start + blockBytes, pcm.length);
    let sum = 0;
    for (let i = start; i < end; i += 2) sum += Math.abs(pcm.readInt16LE(i));
    if (sum > ((end - start) / 2) * 40) return true;
  }
  return false;
}

const services = {
  startDeviceCall,
  endDeviceCall,
  saveDeviceSpeech,
  delegateDeviceCall,
  deviceContext,
  sammyPersonality,
  reviewStreamingReply,
  connectLive,
  openAISpeech,
};
type Services = typeof services & {
  recordUnspokenAnswer?: typeof recordUnspokenAnswer;
  understandTurn?: typeof understandTurn;
  prepareSpeech?: typeof prepareNoteSpeech;
};
export function deviceCall(
  io: DeviceActionIO,
  api: Services = { ...services, recordUnspokenAnswer, understandTurn, prepareSpeech: prepareNoteSpeech },
) {
  const history = callHistory(io.hash, io.id, api.saveDeviceSpeech);
  let provider: ReturnType<typeof connectLive> | undefined;
  let stopped = false,
    admitted = false,
    mediaBlocked = false,
    handingOff = false;
  const timing = process.env.SAMMY_VOICE_TIMING === "1" ? io.trace : undefined;
  let early: { owner: Segment; voice: PreparedVoice; cancel: AbortController; reading?: Reading } | undefined;
  let phraseEnded: (() => void) | undefined;
  const lifetime = new AbortController();
  const games = io.device?.games ?? boardGames;
  let waitingForCaller = !io.device?.startQuestions;
  const media = {
    inputFrames: 0,
    inputBytes: 0,
    nonquietInputFrames: 0,
    providerFrames: 0,
    providerBytes: 0,
    nonquietProviderFrames: 0,
    memberTranscriptDeltas: 0,
    assistantTranscriptDeltas: 0,
  };
  let lastSpeech = Date.now(),
    retainTail = true;
  let closingAt = 0,
    lastReplyAudio = 0,
    lastCallerAudio = 0;
  let requestTimer: NodeJS.Timeout | undefined;
  let launchTimer: NodeJS.Timeout | undefined;
  let pendingBoardRequest: Segment | undefined;
  let preparingGame: AbortController | undefined;
  let gameWordsChanged: (() => void) | undefined;
  let roundPrompt: GameView | undefined;
  let roundPhase: GameView["gamePhase"] | undefined;
  let resultScreen: { since: number; timer: NodeJS.Timeout } | undefined;
  let replayUntil = 0;
  let farewell: "speaking" | "drained" | undefined;
  let farewellTimer: NodeJS.Timeout | undefined;
  let latestMember: Segment | undefined;
  let measured: Promise<unknown> | undefined;
  let retryDial: NodeJS.Timeout | undefined;
  let snapshot = "",
    nextRefresh = 0,
    refreshing = false,
    providerReady = false;
  async function refresh() {
    if (!providerReady || !provider || stopped || refreshing || Date.now() < nextRefresh) return;
    refreshing = true;
    nextRefresh = Date.now() + 2000;
    try {
      const next = await api.deviceContext(io.hash, io.id, snapshot);
      if (stopped || snapshot === next) return;
      const change = deviceContextChange(snapshot, next);
      if (change.reset) {
        io.finish("context_changed");
        return;
      }
      // Keep the lease and revocations live. Do not announce unrelated new
      // arrivals to a call that is finishing its last answer.
      if (closingAt) return;
      if (change.profileUpdate) provider.context(change.profileUpdate, true);
      for (const message of change.capabilityUpdates ?? []) provider.context(message, true);
      // Offer each ordinary change once. The next call reads current records
      // from PostgreSQL even if this session missed a hint.
      snapshot = next;
      for (const message of change.updates ?? []) provider.context(message);
    } catch (error) {
      if (!stopped && error instanceof DeviceCallAccessExpired) io.finish("device_unavailable");
      else if (!stopped) io.trace?.("context_refresh_unavailable");
    } finally {
      refreshing = false;
    }
  }
  let audioId: string | undefined;
  let phraseDrain = Promise.resolve();
  let trailingSilence = 0;
  let leadingAudio = Buffer.alloc(0);
  function keepLeading(pcm: Buffer) {
    // Keep quiet consonants at speech onset while discarding idle transport silence.
    const limit = 1920; // 60 ms
    leadingAudio =
      pcm.length >= limit
        ? Buffer.from(pcm.subarray(-limit))
        : Buffer.concat([leadingAudio.subarray(Math.max(0, leadingAudio.length + pcm.length - limit)), pcm]);
  }
  const segments: Partial<Record<Speaker, Segment>> = {};
  const pending = new Set<Promise<void>>();
  const delegations = new Set<string>();
  const requests: { segment: Segment; request: string; route?: DeviceRequest }[] = [];
  let running: Segment | undefined;
  let working = false,
    gameSpeech = false,
    startedWork = 0,
    latestQuestion = "";
  let awaitingAudio: NodeJS.Timeout | undefined;
  function showWork(active: boolean, launch = false) {
    clearTimeout(awaitingAudio);
    awaitingAudio = undefined;
    if (!io.device?.workState || (working === active && gameSpeech === launch)) return;
    working = active;
    gameSpeech = launch;
    if (!stopped) io.event("call.working", { active, ...(launch && { launch: true }) });
  }
  function currentRequest(segment: Segment, request: string) {
    return matchesRequest(latestMember, segment, request, !!io.device?.startQuestions);
  }
  // Wait for the model to resolve a new utterance before completing a
  // pending launch. A repeated request can share the original handoff.
  async function gameCurrent(segment: Segment, request: string) {
    while (!stopped && !closingAt && !mediaBlocked && latestMember?.repeatingGame) {
      const changed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), segmentGapMs);
        gameWordsChanged = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      gameWordsChanged = undefined;
      if (!changed) {
        // A later complete repeat must not claim this abandoned launch.
        if (latestMember?.repeatingGame)
          latestMember.inFlight = latestMember.inFlight?.filter((item) => item.id !== segment.id);
        return false;
      }
    }
    return !stopped && !closingAt && !mediaBlocked && currentRequest(segment, request);
  }
  function removeQueued(id: string) {
    const index = requests.findIndex((item) => item.segment.id === id && item.segment !== running);
    if (index < 0) return false;
    requests.splice(index, 1);
    return true;
  }
  function resolveLaunch(segment: Segment) {
    if (!segment.repeatingGame) return;
    segment.repeatingGame = false;
    if (!segment.repeatOf && preparingGame) {
      preparingGame.abort();
      flushAudio();
      handingOff = false;
    }
    gameWordsChanged?.();
  }
  function settleMember(segment: Segment, dispatch: boolean) {
    resolveLaunch(segment);
    segment.settled = true;
    for (const { item, decision } of queueDecisions(segment, dispatch, !!api.understandTurn)) {
      if (decision === "withdraw") removeQueued(item.id);
      item.resume?.(decision);
    }
    if (dispatch && segment.held) releaseReply(segment);
    else segment.held = undefined;
    if (dispatch) dispatchSettled(segment);
    // An exact repeat consumes its receipt synchronously. Only the remaining
    // successes need a thread answer, even if this utterance ends at hangup.
    for (const prior of segment.inFlight ?? []) {
      prior.receipt?.unspoken?.();
      prior.receipt = undefined;
    }
  }
  // Metadata for history only. An actual handoff or verified local receipt
  // supplies the request identity. A new caller segment cannot inherit it.
  let relay: { caller?: string; request: ReceiptKey } | undefined;
  function replyToRequest(
    segment: Segment,
    request: string,
    summary: string,
    unspoken?: () => void,
    key?: ReceiptKey,
  ) {
    if (mediaBlocked) return;
    if (stopped || closingAt) {
      // A successful turn can commit while the provider drains, before
      // the recorded end that normally makes a late answer visible.
      if (retainTail) unspoken?.();
      return;
    }
    // An accepted action can finish in chat. Never announce an old result
    // (including a failure or clarification) over the member's new question.
    if (!currentRequest(segment, request)) {
      // The member may still be saying the same request. Keep the receipt
      // with this one utterance, usable only on a complete normalized match.
      const prior =
        latestMember &&
        !latestMember.sounded &&
        !latestMember.settled &&
        !latestMember.routed &&
        latestMember.inFlight?.find((item) => item.id === segment.id);
      if (prior) prior.receipt = { summary, delegation: segment.delegation, unspoken, key };
      else unspoken?.();
      io.trace?.("delegation_superseded");
      return;
    }
    lastSpeech = Date.now(); // A long lookup gets time to speak its answer.
    // A failed verified reading can fall back to Live. Accepting
    // the result doesn't guarantee Live will actually relay it.
    if (segment.write) segment.unspoken = unspoken;
    relay = key && { caller: latestMember?.id, request: key };
    provider?.result(segment.delegation ?? null, summary);
    // Keep Thinking across the gap between the result and Live's first
    // spoken frame. Live can also choose silence or the caller can continue.
    if (working) awaitingAudio = setTimeout(() => showWork(false), 3000);
  }
  function track(promise: Promise<void>) {
    pending.add(promise);
    void promise
      .catch((error) => {
        if (!stopped && error instanceof DeviceCallAccessExpired) io.finish("device_unavailable");
        else if (!stopped) io.trace?.("history_unavailable");
      })
      .finally(() => pending.delete(promise));
  }
  function flushAudio() {
    trailingSilence = 0;
    leadingAudio = Buffer.alloc(0);
    io.playback.stop();
    audioId = undefined;
    phraseDrain = Promise.resolve();
    phraseEnded?.();
  }
  function finishPhrase() {
    if (!audioId) return;
    // A brief acknowledgement can finish before the user finishes.
    // Its quiet padding does not drain the answer to the full turn.
    const reply = segments.assistant;
    if (api.understandTurn && latestMember && reply?.answering === latestMember.id)
      latestMember.earlyReply = reply.endMs < latestMember.endMs;
    // A very short reply may finish inside the correction window. Use
    // the reversible launch hold until the caller's words settle.
    const ending = latestMember?.sounded && latestMember.farewell && !closingAt ? latestMember : undefined;
    if (ending) showWork(true, true);
    phraseDrain = io.playback.end(audioId).catch(() => playbackFailure("playback_unavailable"));
    audioId = undefined;
    trailingSilence = 0;
    phraseEnded?.();
    if (ending?.settled) void beginFarewell(ending);
    const screen = resultScreen;
    if (screen)
      void phraseDrain.then(() => {
        if (screen !== resultScreen || stopped) return;
        clearTimeout(screen.timer);
        screen.timer = setTimeout(dismissResult, Math.max(0, 1800 - (Date.now() - screen.since)));
      });
  }
  function dismissResult() {
    if (!resultScreen) return;
    clearTimeout(resultScreen.timer);
    resultScreen = undefined;
    replayUntil = Date.now() + followUpMs;
    if (!stopped) io.event("device.game", { game: questionsOff, afterPlayback: true });
  }
  function displayRound(view: GameView, afterPlayback = false) {
    roundPrompt = view.gamePhase === "guess" || view.gamePhase === "playing" ? view : undefined;
    clearTimeout(resultScreen?.timer);
    resultScreen = undefined;
    replayUntil = 0;
    if (roundFinished(view.gamePhase)) {
      // The round is over even while its reaction is still on the speaker.
      // A silent Live response must not strand the result on the display.
      roundPhase = undefined;
      resultScreen = { since: Date.now(), timer: setTimeout(dismissResult, 4000) };
    } else roundPhase = view.gamePhase === "off" ? undefined : view.gamePhase;
    io.event("device.game", { game: view, ...(afterPlayback && { afterPlayback: true }) });
  }
  function retireSupersededRound(view: GameView) {
    const next = latestMember;
    const finished = roundFinished(view.gamePhase);
    if (!next || !roundPhase || (!finished && view.gamePhase !== "off")) return;
    displayRound(questionsOff);
    // Review finished after the caller moved on. Undo only the automatic
    // game routing. Keep explicit requests and real Live delegations.
    next.replayQuestions = finished;
    if (next.plan?.kind !== "round") return;
    next.route = undefined;
    if (pendingBoardRequest === next) pendingBoardRequest = undefined;
    if (removeQueued(next.id)) {
      next.routed = false;
      if (next.delegation) runTask(next);
    }
  }
  function saveCaller(segment: Segment) {
    clearTimeout(segment.writeTimer);
    segment.writeTimer = undefined;
    track(history.persist(segment, segment.text, "streaming"));
  }
  function finalize(segment: Segment, interrupted: boolean) {
    return (segment.final ??= finishSegment(segment, interrupted));
  }
  async function finishSegment(segment: Segment, interrupted: boolean) {
    clearTimeout(segment.writeTimer);
    clearTimeout(segment.settleTimer);
    if (segment.speaker === "user" && !segment.settled) {
      segment.checking?.controller.abort();
      settleMember(segment, false);
    }
    // Keep an unheard receipt with the original action in the thread.
    // Never invent spoken history or repeat the write.
    if (retainTail && !mediaBlocked && !segment.sounded && !segment.replyStartedAt) segment.unspoken?.();
    return history.finish(segment, interrupted);
  }
  function newSegment(speaker: Speaker): Segment {
    const segment: Segment = { id: randomUUID(), speaker, text: "", endMs: 0, writes: Promise.resolve() };
    if (speaker === "assistant") {
      segment.answering = latestMember?.id;
      // A short reply can beat the caller's 120 ms write timer. History
      // sorts by first insert. Order the writes without holding up audio.
      if (latestMember && (latestMember.farewell || latestMember.checking) && !latestMember.final) {
        if (latestMember.writeTimer) saveCaller(latestMember);
        segment.writes = latestMember.writes;
      }
      const question = latestQuestion;
      const profile = snapshot.startsWith("{") ? JSON.parse(snapshot).memberProfile : undefined;
      const age = profile?.age ?? profile?.ageBand;
      segment.review = new RollingReplyReview({
        review: async (text, signal) => {
          const started = performance.now();
          io.trace?.("review_start", { segmentId: segment.id, characters: text.length });
          const verdict = await api.reviewStreamingReply(
            text,
            io.profile,
            signal,
            question ? [question] : [],
            undefined,
            age,
          );
          io.trace?.("review_verdict", {
            segmentId: segment.id,
            characters: text.length,
            verdict: typeof verdict === "string" ? verdict : verdict.verdict,
            reviewMs: Math.round(performance.now() - started),
          });
          return verdict;
        },
        publish: (text) => history.persist(segment, text, "streaming"),
        onDecline: () => {
          io.trace?.("review_withdrawn", { segmentId: segment.id, queuedMs: io.playback.pendingBytes / 32 });
          mediaBlocked = true;
          discardEarly();
          flushAudio();
        },
        withdraw: async (reply) => {
          io.finish("response_removed");
          await history.persist(segment, "", "withdrawn", { question, reply });
        },
      });
    }
    return segment;
  }
  function transcript(speaker: Speaker, delta: string, start: number, end: number, _source?: string) {
    if (
      mediaBlocked ||
      (!retainTail && stopped) ||
      !delta ||
      (handingOff && (speaker === "assistant" ? !audioId : !!launchTimer))
    )
      return;
    let current = segments[speaker];
    if (
      current &&
      (farewell || current.farewell || current.checking || current.plan) &&
      current.endMs === end &&
      current.text.endsWith(delta)
    )
      return;
    if (current && speaker === "user" && end < (current.startMs ?? 0)) return;
    if (closingAt && speaker === "user") {
      // Keep late transcript tails from the accepted utterance for
      // history only. No new turn or action may begin while draining.
      if (
        farewell &&
        current &&
        !current.final &&
        start - current.endMs < 450 &&
        current.text.length + delta.length <= 5500
      ) {
        current.text += delta;
        current.endMs = Math.max(current.endMs, end);
      }
      return;
    }
    // Live can stream a separator well before the first word. A blank fragment
    // must not start a turn, cancel a pending action or trigger a withdrawal.
    if (!delta.trim()) {
      // A separator inside held speech belongs to that same reply, even
      // when the next number or word arrives after the buffer drains.
      if (speaker === "assistant" && latestMember?.held && holdReply({ delta, start, end })) return;
      if (current && start - current.endMs <= segmentGapMs && current.text.length + delta.length <= 5500)
        current.text += delta;
      return;
    }
    if (speaker === "user") {
      waitingForCaller = false;
      media.memberTranscriptDeltas++;
    } else if (waitingForCaller || latestMember?.localReply) return;
    else if (holdReply({ delta, start, end })) return;
    else if (pendingBoardRequest && !drainingGameSpeech()) {
      const word = /[\p{L}\p{N}]/u.test(delta);
      // A suppressed acknowledgment can finish before the caller's
      // last word. Its audio alone cannot corroborate the endpoint.
      if (word && api.understandTurn && pendingBoardRequest.lastWord)
        pendingBoardRequest.earlyReply = end < pendingBoardRequest.lastWord.end;
      if (start >= pendingBoardRequest.endMs && word) {
        // Output text may beat its audio. Reopening on the next packet
        // could drop the first word or play part of a discarded answer.
        pendingBoardRequest.suppressedMs ??= 0;
        providerResponding(pendingBoardRequest);
      }
      return;
    } else if (++media.assistantTranscriptDeltas === 1)
      io.trace?.("first_output_transcript", { startMs: start, endMs: end });
    lastSpeech = Date.now();
    const otherSpeaker = speaker === "assistant" ? "user" : "assistant";
    const other = segments[otherSpeaker];
    // Provider streams each speaker separately. Delayed final words or punctuation
    // may arrive after the other speaker has begun on the session timeline.
    if (current) {
      clearTimeout(current.settleTimer);
      current.settleTimer = undefined;
    }
    const words = /[\p{L}\p{N}]/u.test(delta);
    const boundary =
      current &&
      transcriptBoundary(current, other, {
        start,
        words,
        length: delta.length,
        activeGame: current === running && !!current.routed && current.route === "game",
        writing: !!current.write,
        playing: !!audioId,
        hasClassifier: !!api.understandTurn,
        lastCallerAudio,
      });
    if (current && boundary === "next") {
      track(finalize(current, false));
      current = undefined;
    }
    if (other && start >= other.endMs && !other.settleTimer) {
      other.settleTimer = setTimeout(() => {
        if (segments[otherSpeaker] !== other || stopped) return;
        delete segments[otherSpeaker];
        track(finalize(other, false));
      }, segmentGapMs);
    }
    if (!current && speaker === "user") {
      if (awaitingAudio) showWork(false);
      io.trace?.("member_transcript_start", { startMs: start, endMs: end });
      void refresh();
    }
    if (!current) {
      current = newSegment(speaker);
      current.startMs = start;
      if (speaker === "user") {
        dismissResult();
        current.replayQuestions =
          Date.now() < replayUntil &&
          start - Math.max(other?.endMs ?? 0, latestMember?.endMs ?? 0) <= followUpMs;
        replayUntil = 0; // One follow-up, never a standing invitation.
        if (requests.length) {
          const snapshot = queueSnapshot(requests, !!running, running?.write?.pause());
          current.inFlight = snapshot.inFlight;
          current.queued = snapshot.queued;
        }
        const reply = latestMember?.localReceipt ?? other;
        if (
          reply &&
          reply.endMs > (latestMember?.endMs ?? -1) &&
          start >= reply.endMs &&
          start - reply.endMs <= followUpMs
        ) {
          current.previousAnswer = reply;
          if (!audioId && !io.playback.busy) {
            // A new turn after playback seals Live's answer. Local receipts
            // already started the same final check when playback began.
            if (segments.assistant === reply) delete segments.assistant;
            if (!reply.final) track(finalize(reply, false));
            if (latestMember?.sounded || reply.sounded) current.heardReply = reply;
          }
          if (current.heardReply) {
            const plan = latestMember?.plan;
            current.previousService =
              plan?.kind === "timer" ? "timer_set" : plan?.kind === "work" ? "tool" : undefined;
            if (plan?.kind === "clarify" && latestMember && latestMember.text.length <= 500) {
              current.followUp = latestMember.text;
              current.timerPrompt = latestMember.localReceipt === reply && plan.reason === "duration";
            }
            if (latestMember?.prompt?.state === "heard")
              current.invitation = gameInvitation(latestMember.prompt.game, games);
          }
        }
      }
    }
    segments[speaker] = current;
    current.text += delta;
    current.endMs = Math.max(end, current.endMs);
    if (speaker === "user") {
      latestMember = current;
      latestQuestion = current.text;
      const segment = current;
      if (
        api.understandTurn &&
        words &&
        current.sounded &&
        !audioId &&
        other?.answering === current.id &&
        other.endMs < end
      )
        segment.earlyReply = true;
      segment.writeTimer ??= setTimeout(() => saveCaller(segment), 120);
      // A trailing period can land after the check starts. Preserve it
      // in history without revoking a decision or checking twice.
      if ((segment.checking || segment.plan) && /^[.,!…\s]+$/.test(delta)) return;
      // An unopened script has no words to invalidate. Keep the same
      // connection across revisions only until synthesis starts.
      if (early?.reading || early?.owner !== segment) discardEarly();
      if (words) {
        segment.lastWord = { start, end: current.endMs };
        const changingRequest = pendingBoardRequest === segment && !awaitingTail(segment);
        if (changingRequest) segment.revisedRequest = true;
        segment.held?.amend(changingRequest ? "request" : segment.farewell ? "farewell" : undefined);
      }
      segment.checking?.controller.abort();
      segment.checking = undefined;
      if (words) gameWordsChanged?.();
      // Remember a repeat while the original is still running, even if its
      // result arrives during the transcript/delegation settling interval.
      if (!words && (segment.repeatOf || segment.routed || segment.edit)) return;
      segment.plan = undefined;
      segment.quietTail = undefined;
      segment.replaced = undefined;
      segment.keepUnchanged = undefined;
      // A changed write waiting behind other work needs fresh authority,
      // including an alert still missing its duration when Live delegated.
      if (words && (removeQueued(segment.id) || segment.repeatOf)) {
        segment.routed = segment.responding = segment.settled = false;
        segment.delegation = undefined;
      }
      const utterance = spokenWords(segment.text);
      if (segment.routed && boundary === "amend") {
        segment.completesPrompt = true;
        segment.routed = false;
        if (segment.prompt?.state === "ready") segment.delegation = undefined;
      }
      segment.farewell = false;
      segment.launch = segment.edit = segment.route = undefined;
      if (!segment.completesPrompt) segment.prompt = undefined;
      segment.repeatOf = segment.inFlight?.find((item) => item.words === utterance);
      segment.repeatingGame =
        !segment.repeatOf &&
        !!api.understandTurn &&
        segment.inFlight?.some((item) => item.route === "game" && item.id === running?.id);
      clearTimeout(requestTimer);
      if (!segment.routed && api.understandTurn && !stopped && !closingAt && utterance) checkTurn(segment);
      updatePlayback(segment);
      if (
        !segment.routed &&
        (segment.checking || pendingBoardRequest === segment || segment.inFlight || segment.delegation)
      ) {
        segment.stable = segment.settled = false;
        if (words) segment.responding = false;
        const changedAt = (segment.changedAt = Date.now());
        const voices = media.nonquietInputFrames;
        const stable = () => {
          if (segment !== latestMember || stopped || closingAt || mediaBlocked) return;
          const delay =
            api.understandTurn && !segment.sounded && microphoneDelayMs(Date.now(), lastCallerAudio, changedAt);
          if (delay) {
            requestTimer = setTimeout(stable, delay);
            return;
          }
          segment.stable = true;
          // Approval can arrive after the entire microphone tail. Start
          // counting at settlement, independently of the intent result.
          segment.quietTail = {
            since: Date.now(),
            bytes: media.inputBytes,
            voices,
          };
          io.trace?.("transcript_settled", {
            settleMs: Date.now() - changedAt,
            checking: Number(!!segment.checking),
          });
          finishCheck(segment);
        };
        requestTimer = setTimeout(stable, settleMs);
      }
    } else {
      if (latestMember && current.answering === latestMember.id && start >= latestMember.endMs && words) {
        // A response can start on the transcript clock before the first
        // audible packet. A trailing input word still belongs to the line.
        latestMember.responding = true;
        latestMember.replyStartedAt ??= Date.now();
      }
      if (relay && relay.caller === latestMember?.id && current.answering === relay.caller)
        current.receiptFor ??= relay.request;
      current.review!.append(current.text);
    }
  }
  function providerResponding(segment: Segment) {
    if (segment.responding || segment.routed) return;
    segment.responding = true;
    dispatchSettled(segment);
  }
  function updatePlayback(segment: Segment) {
    if (!running && !segment.routed && !awaitingAudio) {
      if ((segment.launch || segment.farewell) && segment.sounded) showWork(true, true);
      else if (gameSpeech) showWork(false);
    }
    // A handoff may come between the first syllable of Live's answer
    // and the last word of the request. Keep that phrase intact.
    const delegated = segment.delegation && !segment.sounded && !retracted(segment.plan);
    if (
      (segment.route ||
        delegated ||
        segment.repeatOf ||
        segment.edit?.action === "clarify" ||
        segment.plan?.kind === "clarify") &&
      !segment.routed &&
      !segment.farewell
    ) {
      if (pendingBoardRequest !== segment && segment.route !== "game" && segment.repeatOf?.route !== "game")
        flushAudio();
      pendingBoardRequest = segment;
    } else if (pendingBoardRequest && (pendingBoardRequest !== segment || !segment.routed))
      pendingBoardRequest = undefined;
  }
  // "Tell me a..." can resolve to conversation after Live has already
  // begun the answer. Keep the onset intact until the existing tail window
  // closes or the last word arrives. This doesn't start a second timer.
  function awaitingTail(segment: Segment) {
    if (segment.settled) return false;
    if (segment.plan?.kind === "game") return !!segment.repeatingGame && segment.plan.game === "choose";
    return (
      segment.plan?.kind === "clarify" &&
      (segment.plan.reason === "duration" || segment.plan.reason === "missing")
    );
  }
  function retracted(plan?: TurnPlan) {
    return plan && "retracted" in plan && plan.retracted;
  }
  // A fast acknowledgement can race the classifier. Hold only the onset
  // of a new reply. Never truncate a phrase already on the speaker. Replay
  // in wire order, through normal transcript review and PCM accounting.
  function holdReply(packet: ReplyPacket) {
    const member = latestMember;
    // Even after classification a delayed confirmation can arrive audio
    // first. Only a retraction needs its first word's timestamp to tell
    // the old claim from a new reply to the corrected utterance.
    const afterRetraction = member && retracted(member.plan) && !member.replyStartedAt;
    if (
      !member ||
      (!member.checking && !awaitingTail(member) && !afterRetraction) ||
      member.sounded ||
      audioId ||
      (member.routed && !afterRetraction) ||
      stopped ||
      closingAt
    )
      return false;
    member.held ??= new LiveReplyBuffer();
    if (!member.held.push(packet)) {
      member.held = undefined;
      member.localReply = true;
    } else if (afterRetraction && "delta" in packet) releaseReply(member);
    else {
      // Expediting can release the buffer synchronously.
      member.checking?.expedite?.();
    }
    return true;
  }
  function checkTurn(segment: Segment) {
    const check: TurnCheck = { controller: new AbortController() };
    segment.checking = check;
    const { signal } = check.controller;
    const received = Date.now();
    const revision = media.memberTranscriptDeltas;
    const voices = media.nonquietInputFrames;
    const phase = roundPhase,
      prompt = roundPrompt;
    const queued = segment.repeatOf ? undefined : segment.queued?.[0];
    const text = segment.text.trim();
    // An input revision owns one timer. It changes from a coalescing
    // wakeup to the hard deadline, and abort clears whichever is active.
    let timer: NodeJS.Timeout;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const currentCheck = () =>
      segment.checking === check &&
      !signal.aborted &&
      !stopped &&
      !closingAt &&
      !mediaBlocked &&
      !launchTimer &&
      segment === latestMember &&
      !segment.routed;
    const start = () => {
      if (!currentCheck()) return;
      check.expedite = undefined;
      const prior = segment.previousAnswer;
      const reusable = approved(segment.heardReply);
      const context = available(segment, reusable);
      const live = snapshot
        ? (JSON.parse(snapshot) as {
            activeAlerts?: TurnState["activeAlerts"];
            projects?: TurnState["projects"];
          })
        : undefined;
      const state: TurnState = {
        channel: "call",
        text,
        roundPrompt: prompt,
        round: phase ?? (segment.replayQuestions ? "recent" : undefined),
        offered: context.offered,
        choices: context.choices,
        replacing: context.replacing,
        queued: queued?.request,
        previousService: reusable ? segment.previousService : undefined,
        earlier: queued ? segment.queued?.slice(1, 5).map((item) => item.request) : undefined,
        activeAlerts: live?.activeAlerts,
        projects: live?.projects
          ?.filter((p) => ["running", "queued", "review", "waiting"].includes(p.status))
          .slice(0, 3),
        previous: reusable ? prior?.text : undefined,
        followUp: reusable && !queued ? segment.followUp : undefined,
        timerPrompt: reusable && !queued && segment.timerPrompt,
        awaitingDetail: !reusable && !queued && !!segment.followUp,
      };
      const started = Date.now();
      function complete(result?: TurnIntent) {
        clearTimeout(timer);
        if (!currentCheck()) return;
        segment.checking = undefined;
        const missing = !result || result.plan.kind === "uncertain";
        // A timeout is never permission to execute an old request. A
        // fresh Live handoff still has the full primary conversation.
        if (
          !queued &&
          missing &&
          (segment.followUp ||
            (!segment.delegation && (segment.revisedRequest || segment.held?.predates(segment.lastWord))))
        )
          result = { plan: { kind: "clarify", reason: "missing" } };
        // A timeout or refusal cannot turn a provisional local match into
        // a win, exit, switch or farewell. Keep the same question available.
        if (phase && api.understandTurn && !queued && missing)
          result = { plan: { kind: "round", move: "hold" } };
        const { current, intent, target } = resolveQueueEdit(
          result,
          queued,
          segment.queued,
          phase === roundPhase && prompt === roundPrompt,
          !!segment.repeatOf,
        );
        if (intent) applyPlan(segment, intent, target);
        if (!awaitingTail(segment)) resolveLaunch(segment);
        io.trace?.("turn_intent", {
          revision,
          checkMs: Date.now() - started,
          choice: current ? (result?.plan.kind ?? "unavailable") : "stale",
          route: segment.route ?? "none",
          queued: Number(!!queued),
          delegated: Number(!!segment.delegation),
        });
        updatePlayback(segment);
        if (voices === media.nonquietInputFrames) prepareCheckedSpeech(segment);
        if (!awaitingTail(segment)) releaseReply(segment);
        finishCheck(segment);
      }
      const waiting = !queued && !segment.repeatOf && !approved(prior) && prior?.final;
      function afterReview(pending: Promise<void>) {
        const recover = () => complete({ plan: { kind: "clarify", reason: "missing" } });
        clearTimeout(timer);
        timer = setTimeout(recover, pendingTimeoutMs);
        void pending.then(() => {
          if (!currentCheck()) return;
          clearTimeout(timer);
          if (approved(prior)) return start();
          // Forget an unavailable offer. The caller may already be
          // asking about something else, so listen without that context.
          if (segment.invitation) {
            segment.invitation = undefined;
            return start();
          }
          recover();
        }, recover);
      }
      if (waiting && segment.invitation) return afterReview(waiting);
      if (!api.understandTurn) return complete();
      // Opening the output-only socket sends neither caller text nor a
      // script. A quantity alone can only overlap this connection setup.
      if (voices === media.nonquietInputFrames && !queued && !state.awaitingDetail && simpleDuration(state))
        reserveVoice(segment);
      timing?.("context_eligibility", { revision, approved: Number(reusable), pending: Number(!!waiting) });
      io.trace?.("turn_check_started", {
        revision,
        endMs: segment.endMs,
        coalescedMs: started - received,
        queued: Number(!!queued),
        sinceVoiceMs: lastCallerAudio ? started - lastCallerAudio : -1,
      });
      timer = setTimeout(
        () => {
          complete();
          check.controller.abort();
        },
        queued ? pendingTimeoutMs : intentTimeoutMs,
      );
      // Run ordinary conversation independently of review. For a pending
      // clarification a context-free vote alone cannot authorize a write.
      function resolve(result?: TurnIntent) {
        if (!currentCheck()) return;
        const plan = result?.plan;
        if (
          !waiting ||
          !segment.followUp ||
          retracted(plan) ||
          (plan?.kind === "talk" && result?.standalone) ||
          plan?.kind === "end" ||
          plan?.kind === "withdraw" ||
          plan?.kind === "game" ||
          plan?.kind === "work" ||
          plan?.kind === "round"
        )
          return complete(result);
        afterReview(waiting);
      }
      void Promise.resolve()
        .then(() =>
          signal.aborted
            ? undefined
            : api.understandTurn!(state, io.profile, signal, (timing) =>
                io.trace?.("decision_returned", { revision, obsolete: Number(signal.aborted), ...timing }),
              ),
        )
        .then(resolve, () => resolve());
    };
    // Coalesce transcript bursts even after the microphone goes quiet. The
    // separate settlement and commit checks still govern all effects.
    timer = setTimeout(start, checkDelayMs(received, lastCallerAudio, !!queued));
    if (!queued)
      check.expedite = () => {
        clearTimeout(timer);
        start();
      };
  }
  function releaseReply(segment: Segment) {
    const held = segment.held;
    const mute =
      (segment.edit?.action === "withdraw" && !segment.farewell) ||
      (!pendingBoardRequest && segment.suppressedMs !== undefined && segment.suppressedMs < 480);
    if (mute) segment.localReply = true;
    if (!held) return;
    const withdrawn = retracted(segment.plan);
    const reply = mute
      ? []
      : pendingBoardRequest
        ? held.packets
        : held.select(!!withdrawn, !!segment.farewell, segment.lastWord);
    if (!reply) return;
    segment.held = undefined;
    io.trace?.("reply_hold", {
      holdMs: Date.now() - held.since,
      events: held.packets.length,
      discarded: held.packets.length - reply.length,
      outcome: !reply.length ? "discarded" : pendingBoardRequest ? "suppressed" : "released",
    });
    if (!reply.length) {
      segment.localReply = true;
      return;
    }
    if (withdrawn) segment.replyStartedAt ??= Date.now();
    for (const packet of reply) {
      if ("pcm" in packet) deliver(packet.pcm);
      else transcript("assistant", packet.delta, packet.start, packet.end);
    }
  }
  function applyPlan(segment: Segment, { plan, edit, pendingIndex }: TurnIntent, queued?: InFlight) {
    if (edit === "keep") {
      segment.keepUnchanged = true;
      segment.edit = undefined;
      edit = undefined;
    }
    if (plan.kind === "uncertain") return;
    if (edit && !queued) return;
    if (plan.kind === "round" && !roundPhase) return;
    if (segment.completesPrompt && plan.kind !== "game" && !edit) return;
    if (edit === "replace" && queued) segment.replaced = queued.request;
    segment.plan = plan;
    if (queued) segment.keepUnchanged = pendingIndex !== "all";
    segment.farewell = plan.kind === "end";
    segment.route = routeFor(plan);
    segment.launch = plan.kind === "game" && plan.game !== "choose" ? plan.game : undefined;
    if (!segment.completesPrompt && plan.kind === "game" && plan.game === "choose")
      segment.prompt = { game: { choosing: true }, state: "preparing" };
    if (queued)
      segment.edit = edit
        ? {
            id: queued.id,
            action:
              edit === "replace" && segment.route
                ? segment.route
                : plan.kind === "withdraw" || plan.kind === "end"
                  ? "withdraw"
                  : "clarify",
          }
        : undefined;
    if (segment.launch) segment.repeatOf = segment.inFlight?.find((item) => item.launch === segment.launch);
    // An unchanged countdown awaiting commitment is still the same timer.
    if (queued && !edit && plan.kind === "timer" && queued.plan?.kind === "timer") segment.repeatOf = queued;
  }
  function finishCheck(segment: Segment) {
    if (!segment.stable || segment.checking || segment.settled || segment.routed || segment !== latestMember)
      return;
    if (awaitingTail(segment) && segment.changedAt) {
      // A fragment is not a finished request. An independently recognized
      // countdown can have a number while Live is still delivering the unit.
      const left = inputTailMs - (Date.now() - segment.changedAt);
      if (left > 0) {
        clearTimeout(requestTimer);
        requestTimer = setTimeout(() => finishCheck(segment), left);
        return;
      }
    }
    settleMember(segment, true);
    void runQueue();
  }
  // Suppression can end while Live is already halfway through a
  // question. Never play only its suffix ("...for?"). A fixed local
  // question is still reviewed and recorded through the speech path.
  async function clarify(segment: Segment, plan: Extract<TurnPlan, { kind: "clarify" }>) {
    segment.routed = true;
    const question =
      plan.reason === "replacement"
        ? (segment.queued?.length ?? 0) > 1 && !segment.keepUnchanged
          ? "I stopped the waiting requests. Which should I do now?"
          : "I stopped that request. What should I do now?"
        : plan.reason === "duration"
          ? durationQuestion
          : "Could you finish that request for me?";
    const request = segment.text.trim();
    const ready = takeEarly(segment, question);
    const prepared =
      ready?.voice ?? (!segment.sounded && pendingBoardRequest === segment ? connectVoice() : undefined);
    try {
      if (segment.sounded || (await playReceipt(segment, request, question, prepared, ready?.reading))) return;
      if (!segment.sounded && latestMember === segment && !stopped && !closingAt && !mediaBlocked)
        provider?.result(segment.delegation ?? null, "No action taken. Ask only: " + question);
    } finally {
      prepared?.close();
      if (pendingBoardRequest === segment) pendingBoardRequest = undefined;
    }
  }
  // A withdrawal can overlap an obsolete confirmation. Never resume
  // the muted phrase, even if verification of the new words fails.
  function acknowledgeWithdrawal(segment: Segment, line: string) {
    segment.routed = true;
    const voices = media.nonquietInputFrames,
      request = segment.text;
    const prepared = connectVoice();
    track(
      renderReceipt(line, prepared)
        .finally(() => prepared?.close())
        .then(async (clip) => {
          if (
            clip &&
            !stopped &&
            !closingAt &&
            !mediaBlocked &&
            !segment.sounded &&
            latestMember === segment &&
            currentRequest(segment, request) &&
            voices === media.nonquietInputFrames
          )
            await deliverReceipt(segment, line, clip);
        }),
    );
  }
  function recoverFollowUp(segment: Segment) {
    discardEarly();
    if (segment.plan?.kind === "talk" && segment.plan.retracted)
      return acknowledgeWithdrawal(segment, "No problem.");
    segment.plan = { kind: "clarify", reason: "missing" };
    segment.route = undefined;
    updatePlayback(segment);
    track(clarify(segment, segment.plan));
  }
  function dispatchSettled(segment: Segment) {
    if (
      stopped ||
      closingAt ||
      mediaBlocked ||
      handingOff ||
      segment !== latestMember ||
      !segment.settled ||
      segment.routed
    )
      return;
    if (segment.farewell) {
      if (segment.sounded) return void beginFarewell(segment);
      // Live normally speaks directly. Only return a line when it delegated
      // instead, keeping a pause open for corrections until speech starts.
      if (segment.delegation && !segment.responding) {
        segment.responding = true;
        provider?.result(segment.delegation, farewellLine);
        segment.delegation = undefined;
      }
      clearTimeout(requestTimer);
      requestTimer = setTimeout(
        () => void beginFarewell(segment),
        segment.localReply ? inputTailMs : segmentGapMs,
      );
      return;
    }
    // A game description or an ambiguous clock time can be missing
    // its final clause. Keep the same line open for one tail window
    // without a handoff. A reply usually corroborates the endpoint,
    // except during a round or when the reply predates the last words.
    const needsTail =
      (segment.earlyReply && !!segment.route) ||
      (roundPhase && segment.route === "game") ||
      (!segment.responding && (segment.plan?.kind === "game" || segment.plan?.kind === "clarify"));
    if (api.understandTurn && needsTail && !segment.delegation && !segment.sounded) {
      const left = inputTailMs - (Date.now() - (segment.changedAt ?? 0));
      if (left > 0) {
        clearTimeout(requestTimer);
        requestTimer = setTimeout(() => dispatchSettled(segment), left);
        return;
      }
    }
    if (segment.plan?.kind === "clarify") return track(clarify(segment, segment.plan));
    if (segment.plan?.kind === "talk" && segment.delegation && !segment.followUp && !segment.plan.retracted) {
      // Live asked Sammy for a tool. Let the primary see the conversation
      // even if the device itself has nothing to do for this turn.
      segment.plan = undefined;
    }
    if (segment.plan?.kind === "talk" && !segment.edit) {
      // Independent conversation can start immediately. A chat vote is
      // not evidence that Live actually answered a waiting caller.
      // A correction within the original request can lose its whole
      // answer to the same overlap as a follow-up. Give Live its normal
      // window, then acknowledge the withdrawal without claiming a result.
      const pending =
        !segment.sounded &&
        (segment.followUp || (segment.plan.retracted && !segment.inFlight?.length && !roundPhase));
      if (segment.delegation && segment.plan.retracted && !segment.sounded && !segment.responding) {
        segment.responding = true;
        provider?.result(segment.delegation, "The request was withdrawn. No action started.");
      }
      if (pending) {
        const left = followUpDelayMs(Date.now(), lastCallerAudio, segment.changedAt ?? 0);
        if (left <= 0) return recoverFollowUp(segment);
        clearTimeout(requestTimer);
        requestTimer = setTimeout(() => dispatchSettled(segment), left);
        return;
      }
      if (segment.delegation) {
        segment.routed = true;
        return;
      }
    }
    if (segment !== pendingBoardRequest && !segment.queued?.length && !segment.delegation) return;
    const edit = segment.edit?.action;
    if (edit === "withdraw" || edit === "clarify") {
      // Drop an ambiguous action, but let the caller finish before asking.
      if (edit === "clarify" && !segment.delegation && !segment.responding) return;
      segment.routed = true;
      if (pendingBoardRequest === segment) pendingBoardRequest = undefined;
      // settleMember has withdrawn this exact pause before claim().
      // An active timer or an unresolved edit has no such proof.
      const prior = segment.queued?.length === 1 && segment.queued[0];
      if (
        !segment.sounded &&
        edit === "withdraw" &&
        segment.plan?.kind === "withdraw" &&
        prior &&
        prior.id === segment.edit?.id &&
        prior.id === running?.id &&
        running.write?.withdrawn &&
        prior.plan?.kind === "timer"
      )
        return acknowledgeWithdrawal(segment, "I won’t start that timer.");
      if (!segment.sounded && (edit === "clarify" || segment.delegation))
        provider?.result(
          segment.delegation ?? null,
          segment.keepUnchanged === false && edit === "clarify"
            ? "Waiting requests were withdrawn. Ask which one to do now."
            : edit === "clarify"
              ? "The request was withdrawn before it started. Ask the member to restate the replacement in full."
              : "The pending request was withdrawn before it started.",
        );
      return;
    }
    // Live sometimes stays silent after a tool result. The device model
    // has already requested a handoff. Wait for a real end of speech, then
    // let Sammy handle the request without a second vote from Live.
    const duration =
      segment.followUp && approved(segment.heardReply) && segment.plan?.kind === "timer" && !segment.edit;
    const silent =
      !segment.delegation &&
      !segment.responding &&
      (segment.plan?.kind === "work" || segment.plan?.kind === "timer");
    if ((duration || silent) && !segment.repeatOf && segment.quietTail) {
      const window = quietWindow(Date.now(), lastCallerAudio, segment.quietTail, media);
      timing?.("duration_guard", {
        remainingMs: window.remainingMs,
        inputMs: window.inputMs,
        continued: Number(window.continued),
      });
      if (window.remainingMs) {
        clearTimeout(requestTimer);
        requestTimer = setTimeout(() => dispatchSettled(segment), window.remainingMs);
      } else if (window.ready) runTask(segment, segment.route);
      else if (duration) recoverFollowUp(segment);
      return;
    }
    if (
      segment.repeatOf ||
      segment.delegation ||
      segment.route === "game" ||
      (segment.route && segment.responding)
    )
      runTask(segment, segment.route);
  }
  // Don't start speculative speech for a game. If audio is already on
  // the wire, keep its transcript under review and let that one phrase end.
  function drainingGameSpeech() {
    return (
      audioId && (pendingBoardRequest?.route === "game" || pendingBoardRequest?.repeatOf?.route === "game")
    );
  }
  let providerReportAt = 0;
  function audio(pcm: Buffer) {
    media.providerFrames++;
    media.providerBytes += pcm.length;
    // Once speech starts, check 10 ms at a time. A soft syllable within
    // a long delta can disappear into its mean right at the 480 ms cut.
    const nonquiet = audible(pcm, !!audioId);
    const elapsed = performance.now();
    if (nonquiet && (++media.nonquietProviderFrames === 1 || !audioId || elapsed >= providerReportAt)) {
      providerReportAt = elapsed + 500;
      const event =
        media.nonquietProviderFrames === 1
          ? "first_provider_voice"
          : audioId
            ? "provider_voice"
            : "provider_phrase_voice";
      io.trace?.(event, { providerMediaMs: media.providerBytes / 32, ...pcmLevels(pcm) });
    }
    // Measure provider onset on arrival, never when a held packet replays.
    if ((latestMember?.held || nonquiet) && holdReply({ pcm, nonquiet })) return;
    deliver(pcm, nonquiet);
  }
  function deliver(pcm: Buffer, nonquiet = audible(pcm, !!audioId)) {
    if (
      stopped ||
      mediaBlocked ||
      waitingForCaller ||
      latestMember?.localReply ||
      ((handingOff || farewell) && !audioId)
    )
      return;
    if (pendingBoardRequest && !drainingGameSpeech()) {
      if (nonquiet) pendingBoardRequest.suppressedMs = 0;
      else if (pendingBoardRequest.suppressedMs !== undefined)
        pendingBoardRequest.suppressedMs += pcm.length / 32;
      if ((pendingBoardRequest.suppressedMs ?? 0) >= 480) pendingBoardRequest.speechDrained?.();
      if (nonquiet) providerResponding(pendingBoardRequest);
      return;
    }
    if (!nonquiet) {
      if (!audioId) {
        keepLeading(pcm);
        return;
      }
      // Use actual silent media duration. Packet delivery jitter alone is
      // neither a turn boundary nor a reason to clear the device speaker.
      // Send the full pause. A buffered board can retire a confirmed near-zero
      // suffix after reply.end without guessing how much speech is still ahead.
      const remain = 15_360 - trailingSilence; // 480 ms of 16 kHz PCM
      const quiet = pcm.subarray(0, Math.min(pcm.length, remain));
      trailingSilence += quiet.length;
      appendAudio(audioId, quiet);
      if (trailingSilence >= 15_360) {
        io.trace?.("provider_quiet", { quietMs: trailingSilence / 32 });
        finishPhrase();
        if (quiet.length < pcm.length && !handingOff) keepLeading(pcm.subarray(quiet.length));
      }
      return;
    }
    lastReplyAudio = lastSpeech = Date.now();
    if (segments.assistant) segments.assistant.sounded = true;
    trailingSilence = 0;
    if (!audioId) {
      // Attribute a phrase once. Its last frames can overlap a new input.
      // They cannot mark that input answered or bypass its reply check.
      if (latestMember) {
        latestMember.sounded = true;
        latestMember.earlyReply = false;
        latestMember.replyStartedAt ??= lastReplyAudio;
        if (latestMember.prompt?.state === "ready") latestMember.prompt.state = "heard";
      }
      audioId = randomUUID();
      io.trace?.("voice_released", { source: "live" });
    }
    const output = leadingAudio.length ? Buffer.concat([leadingAudio, pcm]) : pcm;
    leadingAudio = Buffer.alloc(0);
    appendAudio(audioId, output, awaitingAudio);
    if (latestMember?.sounded && latestMember.farewell && latestMember.settled && !farewell)
      void beginFarewell(latestMember);
  }
  function playbackFailure(reason: string) {
    io.finish(farewell || latestMember?.farewell ? "ended" : reason);
  }
  function appendAudio(reply: string, pcm: Buffer, result?: NodeJS.Timeout) {
    if (!pcm.length) return;
    if (io.playback.pendingBytes + pcm.length > (io.mediaFlow ? flowOutputBytes : legacyOutputBytes)) {
      playbackFailure("playback_overrun");
      return;
    }
    void io.playback
      .append(reply, pcm)
      .then(() => {
        // Order this after reply.start, never briefly light an idle blue face.
        if (result && result === awaitingAudio) showWork(false);
      })
      .catch(() => playbackFailure("playback_unavailable"));
  }
  function available(segment: Segment, includeOffer = true): GameContext {
    if (includeOffer && segment.invitation) return { ...games, ...segment.invitation };
    const pending = segment.inFlight?.find((item) => item.launch);
    if (segment.replayQuestions || roundPhase)
      return {
        ...games,
        replacing: pending?.launch ?? "questions",
        questionsRound: roundPhase ? "active" : "recent",
      };
    return pending ? { ...games, replacing: pending.launch } : games;
  }
  async function drainSpeech() {
    // Bound a stalled provider, not the duration of an audible phrase.
    while (audioId && !stopped && !mediaBlocked) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1200);
        phraseEnded = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      phraseEnded = undefined;
      if (Date.now() - lastReplyAudio >= 1200) finishPhrase();
    }
    await phraseDrain;
  }
  const farewellLine = "Bye for now!";
  async function beginFarewell(segment: Segment) {
    if (stopped || closingAt || mediaBlocked || handingOff || latestMember !== segment || !segment.farewell)
      return;
    clearTimeout(requestTimer);
    if (segment.earlyReply && segment.changedAt) {
      const left = inputTailMs - (Date.now() - segment.changedAt);
      if (left > 0) {
        requestTimer = setTimeout(() => void beginFarewell(segment), left);
        return;
      }
    }
    // Input words can arrive during the first syllables of the farewell.
    // Keep the existing reversible hold through that phrase. The normal
    // quiet boundary commits the close with no extra playback delay.
    if (
      api.understandTurn &&
      audioId &&
      segment.settled &&
      Date.now() - lastReplyAudio < 1200 &&
      Date.now() - (segment.replyStartedAt ?? lastReplyAudio) < 7500
    ) {
      showWork(true, true);
      requestTimer = setTimeout(() => void beginFarewell(segment), 1200);
      return;
    }
    segment.routed = true;
    closingAt = Date.now();
    farewell = "speaking";
    // A retraction can invalidate the entire Live phrase, including its
    // goodbye. Once a checked close is committed, never let a late suffix
    // (possibly a stale action claim) stand in for the missing reply.
    const needsFarewell = !segment.sounded && segment.plan?.kind === "end";
    if (needsFarewell) segment.localReply = true;
    pendingBoardRequest = undefined;
    io.event("call.closing", { reason: "farewell" });
    if (roundPhase) displayRound(questionsOff);
    if (io.device?.endAfterPlayback) showWork(false);
    else showWork(true, true);
    // Bound a stuck provider or playback write independently of the
    // board receipt. Neither deadline adds a pause on a healthy board.
    farewellTimer = setTimeout(() => io.finish("ended"), 8000);
    await drainSpeech();
    if (needsFarewell && !stopped && !mediaBlocked) {
      const clip = await renderReceipt(farewellLine);
      if (clip && !stopped && !mediaBlocked) await deliverReceipt(segment, farewellLine, clip);
    }
    if (stopped || mediaBlocked) return;
    farewell = "drained";
    clearTimeout(farewellTimer);
    if (io.device?.endAfterPlayback) {
      io.event("call.hangup", { afterPlayback: true });
      // The ordinary call.end receipt follows the board's final DAC drain.
      farewellTimer = setTimeout(() => io.finish("ended"), 2500);
    } else {
      // Older boards clear the speaker on call.ended. Allow their jitter
      // buffer to drain beyond the gateway's media deadline.
      farewellTimer = setTimeout(() => io.finish("ended"), 500);
    }
  }
  async function handOffGame(name: DeviceProgram, segment: Segment, request: string) {
    // Never add a second acknowledgement. Keep accepting corrections until the command.
    handingOff = true;
    const hold = (preparingGame = new AbortController());
    const current = () => !hold.signal.aborted && gameCurrent(segment, request);
    const spoke = segment.sounded || !!audioId;
    if (spoke) showWork(true, true);
    await drainSpeech();
    if (!(await current())) {
      handingOff = false;
      return;
    }
    const signal = AbortSignal.any([lifetime.signal, hold.signal, AbortSignal.timeout(1800)]);
    const clip = spoke
      ? null
      : await renderLaunchCue(
          name,
          { profile: io.profile, mode: "managed", voice: io.voice, speed: io.speed },
          signal,
          (text) => api.openAISpeech(text, io.voice, signal, io.speed, io.profile, traceRendition),
        ).catch(() => null);
    if (!(await current())) {
      handingOff = false;
      return;
    }
    if (clip) {
      showWork(true, true);
      io.trace?.("voice_released", { source: "launch" });
      const reply = randomUUID();
      await io.playback.append(reply, clip);
      await io.playback.end(reply);
    } else if (!spoke) io.trace?.("game_launch_speech_unavailable", { program: name });
    if (!(await current())) {
      handingOff = false;
      return;
    }
    preparingGame = undefined;
    io.trace?.("game_handoff", { program: name });
    io.event("device.game", { name, afterPlayback: true });
    launchTimer = setTimeout(() => {
      if (stopped || closingAt || mediaBlocked) return;
      // A board that takes the game returns its launch result in call.end.
      io.trace?.("game_receipt_timeout", { program: name });
      launchTimer = undefined;
      handingOff = false;
      provider?.result(
        null,
        "This device did not confirm it opened the game. Ask the member to try the Games screen.",
      );
    }, 5000);
  }

  function runTask(segment: Segment, route?: DeviceRequest) {
    if (stopped || closingAt || mediaBlocked || handingOff || segment.routed) return;
    segment.routed = true;
    if (segment.repeatOf) {
      const prior = segment.repeatOf;
      if (pendingBoardRequest === segment && !requests.some((item) => item.segment.id === prior.id))
        pendingBoardRequest = undefined;
      if (prior.receipt) {
        const { summary, delegation, key } = prior.receipt;
        prior.receipt = undefined;
        segment.delegation ??= delegation;
        replyToRequest(segment, segment.text, summary, undefined, key);
      }
      return;
    }
    // The profile admits one foreground action at a time. Retain a distinct
    // settled follow-up with its own transcript ID instead of asking twice.
    requests.push({ segment, route, request: segment.text.trim() });
    void runQueue();
  }
  async function runQueue() {
    if (running) return;
    while (requests.length && !stopped && !closingAt && !mediaBlocked && !handingOff) {
      // The preceding action may finish between words of a withdrawal.
      if (latestMember?.queued?.length && !latestMember.settled) return;
      const item = requests[0];
      running = item.segment;
      const plan = running.plan;
      if (
        plan?.kind === "timer" ||
        plan?.kind === "work" ||
        (api.understandTurn && !plan && item.route !== "game")
      )
        running.write = new DeviceWrite();
      if (latestMember?.queued)
        latestMember.queued = latestMember.queued.filter((prior) => prior.id !== item.segment.id);
      showWork(true, !!item.segment.launch && !!item.segment.sounded);
      startedWork = Date.now();
      await performTask(item.segment, item.request, item.route);
      requests.shift();
      running = undefined;
    }
    requests.length = 0;
    if (!awaitingAudio && !farewell && !latestMember?.checking) showWork(false);
  }
  const traceRendition: NonNullable<Parameters<typeof openAISpeech>[5]> = (marks) => {
    io.trace?.("speech_verified", {
      firstPcmMs: Math.round(marks.firstPcmAt - marks.requestedAt),
      verifiedMs: Math.round(marks.verifiedAt - marks.requestedAt),
    });
  };
  function connectVoice(signal = lifetime.signal) {
    return api.prepareSpeech?.(io.profile, io.voice, io.speed, signal, () => io.trace?.("receipt_voice_ready"));
  }
  function discardEarly() {
    if (!early) return;
    timing?.("receipt_discarded", { rendered: Number(!!early.reading) });
    early.cancel.abort();
    early.voice.close();
    early = undefined;
  }
  function reserveVoice(segment: Segment) {
    if (
      early ||
      !api.understandTurn ||
      !api.prepareSpeech ||
      segment !== latestMember ||
      segment.sounded ||
      segment.routed ||
      segment.repeatOf ||
      segment.inFlight ||
      stopped ||
      closingAt ||
      mediaBlocked
    )
      return;
    const cancel = new AbortController();
    const voice = connectVoice(AbortSignal.any([lifetime.signal, cancel.signal]));
    if (voice) early = { owner: segment, voice, cancel };
  }
  // One revision can own one private rendition. No playback, history,
  // provider context or tool reservation is made by this work.
  function prepareCheckedSpeech(segment: Segment) {
    const plan = segment.plan;
    const script =
      plan?.kind === "clarify" && plan.reason === "duration"
        ? durationQuestion
        : plan?.kind === "timer" && plan.seconds
          ? timerStarted(plan.seconds)
          : undefined;
    if (!script || segment !== pendingBoardRequest || segment.edit || segment.sounded) return discardEarly();
    reserveVoice(segment);
    if (!early || early.owner !== segment || early.reading) return;
    timing?.("receipt_preparing", { settled: Number(!!segment.stable) });
    const { voice, cancel } = early;
    early.reading = { script, audio: renderReceipt(script, voice, cancel.signal).finally(voice.close) };
  }
  function takeEarly(segment: Segment, script?: string) {
    if (!early || early.owner !== segment) return;
    if (
      !script ||
      early.reading?.script !== script ||
      segment !== latestMember ||
      segment.sounded ||
      pendingBoardRequest !== segment ||
      stopped ||
      closingAt ||
      mediaBlocked
    )
      return discardEarly();
    const ready = early;
    early = undefined;
    return ready;
  }
  function renderReceipt(summary: string, prepared?: PreparedVoice, cancel?: AbortSignal) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(6000), ...(cancel ? [cancel] : [])]);
    const read = () =>
      prepared
        ? noteSpeechReader((stage, error) =>
            io.trace?.("receipt_speech", { stage, reason: error.reason }),
          ).read(
            (stop) => prepared.synthesize(summary, io.voice, stop, io.speed, io.profile, traceRendition),
            signal,
            false,
          )
        : api.openAISpeech(summary, io.voice, signal, io.speed, io.profile, traceRendition);
    const settings = { mode: "managed" as const, profile: io.profile, voice: io.voice, speed: io.speed };
    return (
      summary === spokenProjectReceipt
        ? renderProjectReceipt(settings, signal, async () => (await read()) ?? undefined)
        : summary === durationQuestion || summary === alertQuestion
          ? renderAlertQuestion(summary, settings, signal, read)
          : read()
    ).catch(() => null);
  }
  // Live can speak even during a handoff (for example, counting aloud
  // instead of setting a timer). Reopening the stream here would start
  // in mid-word. Deliver the checked receipt once
  // through the same transcript-verified voice used for launch cues.
  async function playReceipt(
    segment: Segment,
    request: string,
    summary: string,
    prepared?: PreparedVoice,
    reading?: Reading,
  ) {
    const collision = () => segment.suppressedMs !== undefined && segment.suppressedMs < 480;
    if (
      segment.sounded ||
      !api.understandTurn ||
      (!prepared && !collision()) ||
      segment !== latestMember ||
      pendingBoardRequest !== segment ||
      !currentRequest(segment, request) ||
      stopped ||
      mediaBlocked ||
      closingAt
    )
      return false;
    io.trace?.(collision() ? "receipt_during_speech" : "receipt_ready");
    const clip = await (reading?.script === summary ? reading.audio : renderReceipt(summary, prepared));
    if (segment !== latestMember || !currentRequest(segment, request) || stopped || mediaBlocked || closingAt)
      return false;
    if (!clip) {
      // A chooser is a question, never proof of a launch. A failed
      // rendition cannot authorize the next reply or a Live paraphrase.
      if (prepared && segment.prompt?.state === "ready") {
        segment.prompt = undefined;
        segment.localReply = true;
        io.trace?.("game_prompt_speech_unavailable");
        if (api.recordUnspokenAnswer)
          track(api.recordUnspokenAnswer(io.hash, io.id, segment.id, segment.completesPrompt));
        return true;
      }
      // Never return to the middle of Live's discarded answer. If the
      // earlier phrase won't drain, retain the receipt in the call thread.
      if (collision())
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4000);
          segment.speechDrained = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      segment.speechDrained = undefined;
      if (!collision() || segment !== latestMember || stopped || mediaBlocked || closingAt) return false;
      segment.localReply = true;
      if (segment.plan?.kind !== "clarify" && api.recordUnspokenAnswer)
        track(api.recordUnspokenAnswer(io.hash, io.id, segment.id, segment.completesPrompt));
      return true;
    }
    await deliverReceipt(
      segment,
      summary,
      clip,
      segment.plan?.kind === "clarify"
        ? undefined
        : { message: segment.id, selection: segment.completesPrompt },
    );
    return true;
  }
  async function deliverReceipt(segment: Segment, summary: string, clip: Buffer, key?: ReceiptKey) {
    segment.localReply = segment.sounded = true;
    if (!closingAt) provider?.context("Device reply. Wait for the caller.\n" + summary);
    const reply = newSegment("assistant");
    reply.endMs = Math.max(segment.endMs + 1, media.inputBytes / 32);
    segment.localReceipt = reply;
    reply.receiptFor = key;
    reply.text = summary;
    track(finalize(reply, false));
    const id = randomUUID();
    try {
      io.trace?.("voice_released", { source: "receipt" });
      await io.playback.append(id, clip);
      showWork(false);
      await io.playback.end(id);
      if (segment.prompt?.state === "ready") segment.prompt.state = "heard";
    } catch {
      playbackFailure("playback_unavailable");
    }
  }
  async function performTask(segment: Segment, request: string, route?: DeviceRequest) {
    // Both reservations share a speech line. Only the chooser can be
    // superseded by a selection while its callback is outstanding.
    const selection = segment.completesPrompt;
    const amended = () => !selection && segment.completesPrompt;
    let prepared: PreparedVoice | undefined;
    try {
      let gameProgram: DeviceProgram | undefined;
      let gamePrompt: GamePrompt | undefined;
      let openingRound = false;
      if (
        spokenWords(segment.text) !== spokenWords(request) ||
        (route === "game" && !currentRequest(segment, request))
      )
        return;
      // The queue runs serially. Only an actual prompt callback can
      // authorize the separate selection reservation on this speech line.
      if (selection) {
        if (segment.prompt?.state !== "ready" || route !== "game") return;
        // A late detail may still leave the choice open. Reuse the question
        // already prepared for this turn without making a second reservation.
        if (!segment.launch) {
          if (segment.prompt.question && segment.plan?.kind === "game")
            replyToRequest(segment, request, segment.prompt.question, undefined, { message: segment.id });
          return;
        }
        segment.prompt = undefined;
      }
      // A caller may refer to the answer they just heard. Always finish
      // that exact review before exposing it as a reference to a tool.
      if (route !== "game" && segment.heardReply && !approved(segment.heardReply)) {
        await finalize(segment.heardReply, false);
        if (stopped || closingAt || mediaBlocked || !currentRequest(segment, request)) return;
        if (!approved(segment.heardReply)) return recoverFollowUp(segment);
      }
      io.trace?.("delegation_started", { route: route ?? "provider", delegated: Number(!!segment.delegation) });
      // Connect in parallel with the broker. Keep local launch cues on
      // their dedicated verified path. A round needs its exact clue.
      const plan = segment.plan;
      const timer =
        route === "alert" && plan?.kind === "timer" && plan.seconds ? timerStarted(plan.seconds) : undefined;
      // Keep a private timer reading revocable through admission and
      // claim(). A new microphone frame can arrive before the next word.
      const waiting = timer && early?.owner === segment;
      if (!waiting && early?.owner === segment) discardEarly();
      const exactMove = route === "game" && (roundPhase || segment.launch === "questions");
      if (
        !waiting &&
        api.understandTurn &&
        (segment.write || exactMove) &&
        !segment.sounded &&
        segment === latestMember
      )
        prepared = connectVoice();
      let scheduleChanged = false;
      const result = await api.delegateDeviceCall(
        io.hash,
        io.id,
        segment.id,
        request,
        (game) => {
          if (game.name) {
            gameProgram = game.name;
            segment.launch = game.name === "sammy_swims" ? "swims" : "hoops";
            segment.route = "game";
          } else if (game.prompt) {
            gamePrompt = game.prompt;
          } else {
            if (stopped || closingAt || mediaBlocked || !game.game) return;
            if (!currentRequest(segment, request)) return retireSupersededRound(game.game);
            openingRound = game.game.gamePhase === "ready" && roundPhase !== "ready";
            if (openingRound) io.trace?.("game_round_ready", { program: "twenty_questions" });
            displayRound(game.game, openingRound && segment.sounded);
          }
        },
        {
          available: available(segment, approved(segment.heardReply)),
          completesPrompt: selection,
          plan: segment.plan,
          replaced: segment.replaced,
          write: segment.write,
          canStartRound: async () => {
            segment.route = "game";
            segment.launch = "questions";
            if (segment.sounded) showWork(true, true);
            await drainSpeech();
            return gameCurrent(segment, request);
          },
        },
        () => {
          scheduleChanged = true;
          if (!stopped && !closingAt && !mediaBlocked) {
            io.event("device.schedule.refresh");
            nextRefresh = 0;
            void refresh();
          }
        },
        route,
      );
      io.trace?.("backend_result", { route: route ?? "provider", backendMs: Date.now() - startedWork });
      if (gamePrompt) {
        // Keep proof on the original line even if a repeat arrived.
        // The selection will answer the still-open delegation itself.
        if (amended()) {
          segment.prompt = { game: gamePrompt, state: "ready", question: result };
          return;
        }
        if (latestMember && currentRequest(segment, request)) {
          latestMember.prompt = { game: gamePrompt, state: "ready" };
          // Read the broker's question just as we read a round prompt.
          // Live can turn a request to choose into a false launch claim.
          if (
            api.understandTurn &&
            !segment.sounded &&
            segment === latestMember &&
            pendingBoardRequest === segment &&
            !stopped &&
            !closingAt &&
            !mediaBlocked
          )
            prepared ??= connectVoice();
        }
      }
      if (gameProgram) {
        if (roundPhase) displayRound(questionsOff);
        if (!(await gameCurrent(segment, request))) return;
        if (pendingBoardRequest === segment) pendingBoardRequest = undefined;
        try {
          await handOffGame(gameProgram, segment, request);
        } catch {
          if (!stopped && !mediaBlocked) io.finish("playback_unavailable");
        } finally {
          preparingGame = undefined;
        }
        return;
      }
      // Keep the reviewed instructions, without asking Live to acknowledge
      // a second time if it already spoke during the opening request.
      const spokenResult =
        openingRound && segment.sounded ? result.replace(/^Let’s play Twenty Questions! /, "") : result;
      // Bound the payload passed back to GPT-Live.
      let summary = "";
      for (const character of spokenResult) {
        if (Buffer.byteLength(summary) + Buffer.byteLength(character) > 450) break;
        summary += character;
      }
      if (timer && summary === timer && !scheduleChanged) throw new Error("Unconfirmed schedule change");
      const ready = waiting ? takeEarly(segment, summary === timer ? timer : undefined) : undefined;
      if (ready) prepared = ready.voice;
      const reading = ready?.reading;
      if (waiting && !ready) {
        // A clarification or refusal may arrive before synthesis ends.
        // Never interleave scripts on a single speech connection.
        prepared?.close();
        prepared =
          !stopped && !closingAt && !mediaBlocked && currentRequest(segment, request)
            ? connectVoice()
            : undefined;
      }
      if (
        summary &&
        summary === spokenResult &&
        (await playReceipt(segment, request, summary, prepared, reading))
      ) {
        io.trace?.("delegation_completed", { route: route ?? "provider" });
        return;
      }
      replyToRequest(
        segment,
        request,
        summary,
        () => {
          if (api.recordUnspokenAnswer) track(api.recordUnspokenAnswer(io.hash, io.id, segment.id, selection));
        },
        { message: segment.id, selection },
      );
      io.trace?.("delegation_completed", { route: route ?? "provider" });
    } catch (error) {
      if (error instanceof SupersededDeviceWrite) {
        io.trace?.("delegation_withdrawn", { route: route ?? "provider" });
        return;
      }
      io.trace?.("delegation_failed", { route: route ?? "provider" });
      replyToRequest(
        segment,
        request,
        "Completion could not be confirmed. Say what is uncertain without claiming success or retrying.",
      );
    } finally {
      if (early?.owner === segment) discardEarly();
      prepared?.close();
      if (!amended() && (pendingBoardRequest === segment || pendingBoardRequest?.repeatOf?.id === segment.id))
        pendingBoardRequest = undefined;
    }
  }

  async function delegate(id: string, offset: number) {
    if (stopped || closingAt || mediaBlocked || handingOff || delegations.has(id)) return;
    delegations.add(id);
    const check = latestMember?.checking;
    if (check) {
      check.expedite?.();
    }
    // No second delay when the transcript already covers this handoff.
    // The semantic route must still settle. If audio is ahead of the
    // transcript, keep the existing grace period to locate the right turn.
    if (!api.understandTurn || !latestMember || offset > latestMember.endMs) await sleep(350);
    if (stopped || closingAt || mediaBlocked || handingOff) return;
    const segment = latestMember;
    if (segment && offset < (segment.startMs ?? 0)) return; // A late notice for an earlier turn.
    if (
      !segment ||
      !segment.text.trim() ||
      !Number.isFinite(offset) ||
      Math.abs(offset - segment.endMs) > 8000 ||
      delegations.size > 32
    ) {
      io.trace?.("delegation_skipped", { reason: "unmatched" });
      provider?.result(id, "No action started. Ask the member to clarify their current request.");
      return;
    }
    if (segment.delegation) return;
    segment.delegation = id;
    if (segment.routed) return;
    // A client handoff can arrive without a device action.
    // Suppress unsupported acknowledgements on this path too. The broker
    // may decide to save dictated words rather than execute their content.
    if (api.understandTurn) updatePlayback(segment);
    if (
      segment.stable === false ||
      segment.checking ||
      segment.plan ||
      segment.farewell ||
      segment.route ||
      segment.queued?.length ||
      segment.edit
    )
      dispatchSettled(segment);
    else runTask(segment);
  }
  const started = Date.now();
  function quietHours() {
    if (stopped || closingAt) return;
    closingAt = Date.now();
    discardEarly();
    clearTimeout(requestTimer);
    latestMember?.checking?.controller.abort();
    showWork(false);
    if (
      !providerReady ||
      (!audioId &&
        !io.playback.busy &&
        !requests.length &&
        closingAt - lastCallerAudio > 5000 &&
        (!latestMember || closingAt - lastSpeech > 5000))
    )
      io.finish("quiet_hours");
  }
  io.quiet?.addEventListener("abort", quietHours, { once: true });
  const watchdog = setInterval(() => {
    const now = Date.now();
    if (now >= nextRefresh + 6000) void refresh();
    const action = watchdogAction(now, {
      started,
      closingAt,
      lastReplyAudio,
      lastSpeech,
      startedWork,
      farewell: !!farewell,
      playing: !!audioId,
      busy: io.playback.busy,
      pending: !!requests.length,
    });
    if (action === "drain") finishPhrase();
    else if (action) io.finish(action);
  }, 1000);
  async function open() {
    let preferences: ActivePreferences | void = undefined;
    const [personality, context] = await Promise.allSettled([
      api.sammyPersonality(),
      (async () => {
        preferences = await api.startDeviceCall(io.hash, io.id);
        admitted = true;
        io.trace?.("call_admitted");
        if (stopped) return "";
        // The board can play its local clip while the Live session connects.
        // Only an admitted call gets a greeting. Media still requires call.ready.
        if (io.device?.earlyGreeting && !io.device.startQuestions && !io.quiet?.aborted)
          io.event("call.greeting", { greetingVoice: openAIVoices[io.voice] });
        const value = await api.deviceContext(io.hash, io.id);
        io.trace?.("context_loaded", { contextBytes: Buffer.byteLength(value) });
        return value;
      })(),
    ]);
    if (stopped) return;
    if (personality.status === "rejected") throw personality.reason;
    if (context.status === "rejected") throw context.reason;
    if (io.confirmAccess && (!(await io.confirmAccess()) || stopped || closingAt)) return;
    snapshot = context.value;
    nextRefresh = Date.now() + 2000;
    dial(1, withPreferences(personality.value, preferences), context.value);
  }
  function dial(attempt: number, personality: string, context: string) {
    io.trace?.("provider_dial", { attempt });
    provider = api.connectLive(
      liveStartup(personality, context, io.voice, io.speed, {
        games,
        startQuestions: io.device?.startQuestions,
      }),
      {
        ready: () => {
          providerReady = true;
          io.trace?.("provider_ready");
          io.event(
            "call.ready",
            io.device?.startQuestions || io.device?.earlyGreeting
              ? undefined
              : { greetingVoice: openAIVoices[io.voice] },
          );
          if (io.device?.startQuestions) {
            const request = newSegment("user");
            request.text = "Let's play Twenty Questions.";
            request.plan = { kind: "game", game: "questions" };
            pendingBoardRequest = request;
            runTask(request, "game");
          }
        },
        socketOpened: () => io.trace?.("provider_start_sent"),
        audio,
        transcript,
        delegate: (id, offset) => {
          void delegate(id, offset);
        },
        usage: (seconds, confirmed) => {
          // This connection never enters provider standby. Only calculate an
          // estimate when the provider confirmed its final duration.
          measured = scopedDb(io.profile)
            .query(
              `INSERT INTO profile_usage_events(profile_id,kind,event_id,provider,model,units,estimated_usd)
           VALUES ($1,'provider',$2,'openai','gpt-live-1.1',$3,$4) ON CONFLICT DO NOTHING`,
              [
                io.profile,
                "openai:live:" + io.id,
                { active_seconds: seconds, confirmed },
                confirmed ? usageEstimate("openai", "gpt-live-1.1", { active_seconds: seconds }) : null,
              ],
            )
            .catch(() => console.warn("Live usage recording unavailable"));
        },
        closed: (detail) => {
          io.trace?.("provider_closed", {
            reason: detail.reason,
            closeCode: detail.code,
            ready: Number(detail.ready),
            ...(detail.status === undefined ? {} : { status: detail.status }),
            attempt,
          });
          if (stopped || handingOff) return;
          if (!farewell && latestMember?.settled && latestMember.farewell) void beginFarewell(latestMember);
          if (farewell) {
            finishPhrase();
            return;
          }
          if (detail.retryable && attempt === 1) {
            retryDial = setTimeout(async () => {
              try {
                if (io.confirmAccess && !(await io.confirmAccess())) return;
                if (!stopped && !closingAt) dial(2, personality, context);
              } catch {
                io.finish("call_unavailable");
              }
            }, 250);
            return;
          }
          io.finish(detail.ready ? "provider_disconnected" : "call_unavailable");
        },
      },
      io.profile,
    );
  }
  const opening = open();
  void opening.catch(() => io.finish("call_unavailable"));
  async function stop(reason = "ended") {
    stopped = true;
    discardEarly();
    running?.speechDrained?.();
    latestMember?.checking?.controller.abort();
    showWork(false);
    lifetime.abort();
    gameWordsChanged?.();
    clearTimeout(retryDial);
    clearTimeout(requestTimer);
    clearTimeout(launchTimer);
    clearTimeout(farewellTimer);
    clearTimeout(resultScreen?.timer);
    resultScreen = undefined;
    clearInterval(watchdog);
    if (farewell !== "drained") flushAudio();
    retainTail = reason === "ended" || reason === "disconnected" || reason === "quiet_hours";
    const drain = provider?.close();
    // Speech may arrive before a user hangs up. Finish rolling decisions even
    // after the network socket closes so a provisional bubble cannot survive.
    await opening.catch(() => {});
    await drain;
    await measured;
    const device = io.deviceAudioStats?.(),
      uplink = io.uplinkStats?.();
    console.info(
      JSON.stringify({
        source: "device_call",
        event: "media_summary",
        callId: io.id,
        reason,
        elapsedMs: Date.now() - started,
        ...media,
        uplinkFormat: uplink?.format,
        wireInputBytes: uplink?.bytes,
        deviceFrames: device?.frames ?? 0,
        deviceBytes: device?.bytes ?? 0,
        wireOutputBytes: device?.wireBytes ?? 0,
        downlinkBackpressureMs: device?.backpressureMs ?? 0,
        maxSocketBacklog: device?.maxSocketBacklog ?? 0,
      }),
    );
    const final = Object.values(segments).map((segment) =>
      finalize(segment, reason !== "ended" && reason !== "quiet_hours"),
    );
    await Promise.allSettled([...pending, ...final]);
    if (admitted) await api.endDeviceCall(io.hash, io.id, reason);
  }
  return {
    audio(pcm: Buffer) {
      if (stopped || mediaBlocked) return;
      // Continue the Live clock through the last answer without forwarding
      // any more microphone data from this or an older paired board.
      if (closingAt) {
        provider?.audio(Buffer.alloc(pcm.length));
        return;
      }
      media.inputFrames++;
      media.inputBytes += pcm.length;
      if (audible(pcm)) {
        discardEarly();
        lastCallerAudio = Date.now();
        media.nonquietInputFrames++;
        waitingForCaller = false;
      }
      provider?.audio(pcm);
    },
    stop,
  };
}
