import { transaction } from "../db";
import { liveTurn, type Scope } from "../family-context";
import { familyPublicationText } from "../family-publication";
import {
  boardGames,
  gameActions,
  gameInstructions,
  gameReply,
  gameSelection,
  handheldGameGuidance,
  readGameAction,
  type DeviceProgram,
  type GameContext,
  type GamePrompt,
} from "./device-games";
import type { TurnPlan } from "./turn-intent";
import type { DeviceWrite } from "../device-write";
import {
  playTwentyQuestions,
  questionsOff,
  roundFinished,
  startTwentyQuestions,
  type Round,
  type GameView,
} from "./twenty-questions";

export type GameRequestContext = {
  available: GameContext;
  completesPrompt?: boolean;
  canStartRound?: () => Promise<boolean>;
  plan?: TurnPlan;
  replaced?: string;
  write?: DeviceWrite;
};

export type GameDirective = { name?: DeviceProgram; game?: GameView; prompt?: GamePrompt };

export function gameTurnGuidance(available: GameContext, games: GameContext | undefined, isNote: boolean) {
  return {
    // Rules questions still need descriptions, without enabling a launch.
    instructions: !games
      ? handheldGameGuidance(available)
      : [
          gameInstructions(games),
          isNote &&
            games.questions &&
            "Voice notes never continue a round. Only a new request to play Twenty Questions gets directions to start it from Games.",
        ]
          .filter(Boolean)
          .join("\n"),
    deviceActions: gameActions(games),
  };
}

export async function deviceGameTurn(
  scope: Scope,
  hash: Buffer,
  question: string,
  callId: string | undefined,
  signal: AbortSignal,
  notify: (event: GameDirective) => void,
  context: GameRequestContext = { available: boardGames },
) {
  // A recording has no listening session. In particular, never resume the
  // old shared "voice-notes" round after the member has returned home.
  const isNote = callId === undefined;
  const canPlayRound = !isNote && context.available.questions;
  const saved = canPlayRound
    ? await transaction(async (client) => {
        const live = await liveTurn(client, scope);
        if (!live) throw new Error("Device game access expired");
        const {
          rows: [row],
        } = await client.query<{ round: Round | null }>(
          `SELECT CASE WHEN twenty_questions->>'talk'=$2
      AND (twenty_questions->>'revision')::int=$3 THEN twenty_questions->'round' END AS round
      FROM voice_bindings WHERE token_hash=$1`,
          [hash, callId, live.context_revision],
        );
        const saved = row?.round;
        return saved?.phase === "ready" || saved?.phase === "playing" ? saved : null;
      })
    : null;
  // A delegated turn may arrive without a usable semantic plan. A saved
  // Live round must not fall back to interpreting the words a second way.
  const plan: TurnPlan | undefined = context.plan ?? (saved ? { kind: "round", move: "hold" } : undefined);
  // If there was no settled choice, let the primary interpret the complete
  // conversation using the installed catalog. Never guess from title words.
  const games = !plan || plan.kind === "uncertain" ? context.available : undefined;
  const request = plan?.kind === "game" ? gameSelection(plan.game, context.available) : undefined;
  let action = request?.action;
  // New rounds start through the shared action below. Only existing
  // call-scoped rounds interpret the transcript as a move.
  let move =
    !saved ||
    (plan?.kind !== "game" && plan?.kind !== "round") ||
    request?.clarification ||
    (action && gameReply(action).program)
      ? undefined
      : await playTwentyQuestions(
          saved,
          question,
          signal,
          undefined,
          scope.profileId,
          plan?.kind === "round"
            ? plan.move
            : plan?.kind === "game" && plan.game === "questions"
              ? "restart"
              : undefined,
        );
  // On Live, "What was it?" is an invitation to chat. The last wrong
  // guess already decided the round, even if the caller never reveals it.
  if (move?.round?.phase === "reveal")
    move = { ...move, round: null, view: { ...move.view, gamePhase: "ended", gameText: "You stumped me!" } };
  return {
    immediate: Boolean(request || move),
    ...gameTurnGuidance(context.available, games, isNote),
    takeDeviceAction(kind: unknown) {
      action = readGameAction(kind, games);
      return Boolean(action);
    },
    async finish() {
      const reply = action && gameReply(action);
      if (canPlayRound && !move && reply?.startRound) move = startTwentyQuestions();
      const directions = isNote && (reply?.startRound || action === "offer_twenty_questions");
      const script = directions
        ? "Swipe right from home and tap Twenty Questions to play."
        : (move?.text ?? reply?.text ?? request?.clarification);
      if (!script) return;
      const published =
        move || directions
          ? await familyPublicationText(script, scope.profileId, signal, undefined, scope.id)
          : script;
      // Review can outlive the request. Don't leave an invisible new
      // round on the binding when the caller has changed their mind.
      if (
        move?.round?.phase === "ready" &&
        saved?.phase !== "ready" &&
        context.canStartRound &&
        !(await context.canStartRound())
      )
        throw new Error("Game request superseded");
      signal.throwIfAborted();
      await transaction(async (client) => {
        const live = await liveTurn(client, scope);
        if (!live) throw new Error("Device game access expired");
        if (!isNote && (move || reply?.program)) {
          // A game decision can outlive this call. A later call on the
          // same binding owns its own round, including while review drains.
          const round = move?.round;
          const active =
            round && !roundFinished(round.phase) && published === script
              ? { talk: callId, revision: live.context_revision, round }
              : null;
          await client.query(
            `UPDATE voice_bindings b SET twenty_questions=$2 WHERE token_hash=$1
            AND EXISTS (SELECT 1 FROM device_calls c WHERE c.binding_id=b.id AND c.id=$3
              AND c.context_revision=$4 AND c.ended_at IS NULL)`,
            [hash, active, callId, live.context_revision],
          );
        }
        await client.query(
          `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,
          answered_at=clock_timestamp() WHERE id=$1`,
          [scope.id, published],
        );
      });
      if (published !== script && move) notify({ game: questionsOff });
      else if (published === script) {
        const prompt = reply?.prompt ?? request?.prompt;
        if (move) notify({ game: move.view });
        else if (reply?.program) notify({ name: reply.program });
        else if (!isNote && prompt) notify({ prompt });
      }
    },
  };
}
