import { durationAnswer, timerQuantity } from "./handheld/timer-quantity";
import type { PrimaryRequest } from "./managed-primary-context";
import type { TurnPlan } from "./handheld/turn-intent";

type Context = PrimaryRequest["conversation"];

// The broker still re-reads the paired binding, including quiet hours and
// existing alerts. Reparse the actual admitted text. No model-provided
// arbitrary number, clock or operation can take this shortcut.
export function resolvedAlert(context: Context, plan?: TurnPlan) {
  if (plan?.kind !== "timer" || !context.voice || !context.chatTools.device_alert) return;
  const kind = "device_alert";
  if (
    plan.seconds &&
    !context.supersededRequest &&
    (plan.durationReply ? durationAnswer(context.question)?.seconds : timerQuantity(context.question)) ===
      plan.seconds
  )
    return { kind, operation: "set", target: "timer", seconds: plan.seconds };
}
