import type { DeviceWrite } from "../lib/device-write";
import type { GameContext } from "../lib/handheld/device-games";
import { spokenWords } from "../lib/handheld/spoken-request";
import {
  unresolvedEdit,
  type DeviceRequest,
  type TurnIntent,
  type TurnPlan,
} from "../lib/handheld/turn-intent";

export type ReceiptKey = { message: string; selection?: boolean };
type Action = {
  id: string;
  route?: DeviceRequest;
  launch?: GameContext["replacing"];
  plan?: TurnPlan;
};
type Resume = ReturnType<DeviceWrite["pause"]>;
export type InFlight = Action & {
  words: string;
  request: string;
  resume?: Resume;
  receipt?: { summary: string; delegation?: string; unspoken?: () => void; key?: ReceiptKey };
};

type Request = { segment: Action; request: string; route?: DeviceRequest };

// Keep execution order for duplicate detection. Edits count backwards from
// the newest reversible request. A running write can appear in that list
// only if its owner obtained a pause before the write was claimed.
export function queueSnapshot(requests: readonly Request[], running: boolean, resume?: Resume) {
  const inFlight: InFlight[] = requests.map(({ segment, request, route }) => ({
    id: segment.id,
    words: spokenWords(request),
    request,
    plan: segment.plan,
    route: segment.route ?? route,
    launch: segment.launch,
  }));
  if (resume && inFlight.length) inFlight[0].resume = resume;
  const queued = inFlight.slice(running && !resume ? 1 : 0).reverse();
  return { inFlight, queued };
}

type Caller = { text: string; startMs?: number; repeatOf?: { id: string } };

// A game started through the menu has no caller transcript. A completed
// repeat can share a receipt, but a different question cannot inherit it.
export function currentRequest(
  latest: Caller | undefined,
  original: Caller & { id: string },
  request: string,
  menuStart: boolean,
) {
  return (
    (!latest && original.startMs === undefined && menuStart) ||
    latest?.repeatOf?.id === original.id ||
    (latest === original && spokenWords(latest.text) === spokenWords(request))
  );
}

function validEdit(result?: TurnIntent) {
  if (!result?.edit) return false;
  const kind = result.plan.kind;
  if (result.edit === "withdraw") return kind === "withdraw" || kind === "end" || kind === "clarify";
  if (result.pendingIndex === "all") return false;
  if (result.edit === "replace") return kind === "timer" || kind === "work" || kind === "game";
  return kind !== "withdraw";
}

// A stale, missing or contradictory edit cannot release an earlier write.
// Return the correction to apply and its target. Applying it is the call
// owner's responsibility, including aborting or resuming a real reservation.
export function resolveQueueEdit(
  result: TurnIntent | undefined,
  active: InFlight | undefined,
  queue: readonly InFlight[] | undefined,
  sameRound: boolean,
  repeat: boolean,
) {
  const current = sameRound && (!active || active.id === queue?.[0]?.id);
  const target = active && queue?.[typeof result?.pendingIndex === "number" ? result.pendingIndex : 0];
  if (active && (!current || !target || !validEdit(result))) {
    return { current, intent: unresolvedEdit(), target: active };
  }
  return { current, intent: current && !repeat ? result : undefined, target };
}

type Settlement = {
  queued?: InFlight[];
  repeatOf?: InFlight;
  keepUnchanged?: boolean;
  edit?: { id: string };
};

export function queueDecisions(turn: Settlement, dispatch: boolean, hasClassifier: boolean) {
  const keep = dispatch && (!hasClassifier || turn.repeatOf || turn.keepUnchanged);
  return (turn.queued ?? []).map((item) => ({
    item,
    decision: !keep || turn.edit?.id === item.id ? ("withdraw" as const) : ("keep" as const),
  }));
}
