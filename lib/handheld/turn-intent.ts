import { askDecisions, type Answers, type DecisionTiming } from "../openai-decisions";
import { intentQuestions, simpleDuration, turnEvidence, type TurnState } from "./intent-questions";

export { intentQuestions, turnEvidence, type TurnState };
// An upper bound, never a settlement delay.
export const intentTimeoutMs = 1200;
export const pendingTimeoutMs = 3800;
type Game = NonNullable<TurnState["offered"]>;
type AnswerMeaning = "correct" | "wrong" | "yes" | "clue" | "revision";
export type RoundIntent =
  | "leave"
  | "repeat"
  | "restart"
  | "ready"
  | "hold"
  | "wait"
  | { meaning: AnswerMeaning; prompt: NonNullable<TurnState["roundPrompt"]> };
export type DeviceRequest = "game" | "alert" | "tool";
export type TurnPlan =
  | { kind: "uncertain" | "withdraw" }
  | { kind: "talk" | "end"; retracted?: true }
  | { kind: "clarify"; reason: "missing" | "replacement" | "duration" }
  | { kind: "game"; game: Game | "choose" }
  | { kind: "round"; move: RoundIntent }
  | { kind: "timer"; seconds?: number; durationReply?: true }
  | { kind: "work" };
export type TurnIntent = {
  plan: TurnPlan;
  standalone?: true;
  edit?: "keep" | "withdraw" | "replace";
  pendingIndex?: number | "all";
};

// This is also the gateway's answer to a stale or missing queue check.
// No earlier request is released by an unrecognized or failed result.
export function unresolvedEdit(pendingIndex: number | "all" = "all"): TurnIntent {
  return { plan: { kind: "clarify", reason: "replacement" }, edit: "withdraw", pendingIndex };
}

function chosenPlan(state: TurnState, choice: string): TurnPlan {
  switch (choice) {
    case "talk":
      return { kind: "talk" };
    case "end":
      return { kind: "end" };
    case "retract":
      return { kind: "talk", retracted: true };
    case "delegate":
      return { kind: "work" };
    case "swims":
    case "hoops":
    case "questions":
    case "choose":
      return { kind: "game", game: choice };
    case "duration":
      return { kind: "clarify", reason: "duration" };
    case "timer": {
      const time = simpleDuration(state);
      if (time)
        return {
          kind: "timer",
          seconds: time.seconds,
          ...(state.followUp && { durationReply: true as const }),
        };
      break;
    }
    case "hold":
    case "wait":
    case "leave":
    case "repeat":
    case "ready":
      return { kind: "round", move: choice };
    case "correct":
    case "wrong":
    case "yes":
    case "clue":
    case "revision":
      if (state.roundPrompt) return { kind: "round", move: { meaning: choice, prompt: state.roundPrompt } };
  }
  return { kind: "uncertain" };
}

// Bind the model's choice to the actual device state. Only a queued write
// has an edit and only the currently displayed round can accept a move.
export function interpretTurn(state: TurnState, answers: Answers): TurnIntent {
  const plan = chosenPlan(state, answers.action.value);
  if (!state.queued) return { plan, ...(plan.kind === "talk" && { standalone: true as const }) };
  const edit = answers.pending?.value;
  if (edit === "keep") return { plan, edit };
  const target = answers.which?.value ?? "latest";
  const index =
    target === "latest"
      ? 0
      : target === "all"
        ? "all"
        : state.earlier?.map((_, i) => "older" + (i + 1)).indexOf(target);
  if (index === undefined || index === -1 || edit === "unclear") return unresolvedEdit();
  const pendingIndex = index === "all" || target === "latest" ? index : index + 1;
  if (edit === "withdraw")
    return {
      plan: plan.kind === "end" ? { ...plan, retracted: true } : { kind: "withdraw" },
      edit,
      pendingIndex,
    };
  if (edit === "replace" && pendingIndex !== "all")
    return { plan: plan.kind === "game" ? plan : { kind: "work" }, edit, pendingIndex };
  return unresolvedEdit();
}

export function routeFor(plan: TurnPlan): DeviceRequest | undefined {
  if (plan.kind === "round" || plan.kind === "game") return "game";
  if (plan.kind === "timer") return "alert";
  if (plan.kind === "work") return "tool";
}

export async function understandTurn(
  state: TurnState,
  profile: string,
  signal: AbortSignal,
  timing?: DecisionTiming,
): Promise<TurnIntent | undefined> {
  if (signal.aborted) return;
  const answers = await askDecisions(
    "live_intent",
    profile,
    turnEvidence(state),
    intentQuestions(state),
    AbortSignal.any([signal, AbortSignal.timeout(state.queued ? pendingTimeoutMs : intentTimeoutMs)]),
    timing,
  );
  if (signal.aborted) return;
  if (answers) return interpretTurn(state, answers);
  if (state.queued) return unresolvedEdit();
}
