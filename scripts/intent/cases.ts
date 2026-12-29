import type { TurnIntent, TurnState } from "../../lib/handheld/turn-intent";

// Fictional turns and explicit decisions. These cases measure how the app
// handles a choice. They cannot measure which choice a live model would make.
type Setup =
  | "ordinary"
  | "offer"
  | "chooser"
  | "unheard"
  | "stale"
  | "nohoops"
  | "timer"
  | "alarm"
  | "project"
  | "ready"
  | "playing"
  | "guess"
  | "pending";

function scenario(
  id: string,
  text: string,
  action: string,
  expected: string,
  tag: Setup = "ordinary",
  pending?: "keep" | "withdraw" | "replace",
) {
  const state: TurnState = { text, channel: "call" };
  switch (tag) {
    case "offer":
      state.previous = "Would you like to play Sammy Hoops?";
      state.offered = "hoops";
      break;
    case "chooser":
      state.previous = "Which game would you like?";
      state.choices = ["questions", "hoops", "swims"];
      break;
    case "playing":
    case "guess":
    case "ready":
      state.previous =
        tag === "ready"
          ? "Tell me when you're ready."
          : tag === "playing"
            ? "Does it grow?"
            : "Is it a sunflower?";
      state.replacing = "questions";
      state.round = tag;
      if (tag !== "ready") state.roundPrompt = { gamePhase: tag, gameCount: 3, gameText: state.previous };
      break;
    case "pending":
      state.queued = "Set a timer for three minutes.";
      break;
    case "alarm":
    case "timer":
      state.previous = tag === "alarm" ? "Your alarm is set." : "I started a five minute timer.";
      state.previousService = tag === "alarm" ? "tool" : "timer_set";
      state.activeAlerts = [tag];
      break;
    case "project":
      state.previous = "I'm working on the map.";
      state.previousService = "tool";
      break;
  }
  return { id, state, tag, action, pending, expected };
}

export const calls = [
  scenario("chat", "How do stars shine?", "talk", "chat"),
  scenario("quotation", "Why did the bird say goodbye?", "talk", "chat"),
  scenario("farewell", "I have to go. Bye!", "end", "end"),
  scenario("note", "Please save my grocery list.", "delegate", "delegate"),
  scenario("timer", "Set a timer for seven minutes.", "timer", "timer_set"),
  scenario("withdrawal", "Start a countdown. Actually, never mind.", "retract", "chat"),
  scenario("swimming", "Let's play the swimming game.", "swims", "swims"),
  scenario("basketball", "Let's shoot baskets.", "hoops", "hoops"),
  scenario("questions", "Can we play Twenty Questions?", "questions", "questions"),
  scenario("missing game", "Can I play basketball?", "hoops", "clarify", "nohoops"),
  scenario("accepted offer", "Yes please!", "hoops", "hoops", "offer"),
  scenario("chosen game", "Swimming please.", "swims", "swims", "chooser"),
  scenario("unheard offer", "Sure.", "talk", "chat", "unheard"),
  scenario("expired offer", "Yes.", "talk", "chat", "stale"),
  scenario("timer status", "How long is left?", "delegate", "delegate", "timer"),
  scenario("alarm change", "Make it an hour later.", "delegate", "delegate", "alarm"),
  scenario("project update", "Add a compass to it.", "delegate", "delegate", "project"),
  scenario("begin round", "I am ready.", "ready", "move", "ready"),
  scenario("wait for caller", "Let me think.", "wait", "move", "ready"),
  scenario("answer question", "Yes, it grows.", "yes", "move", "playing"),
  scenario("answer guess", "You got it!", "correct", "move", "guess"),
  scenario("exit game", "Let's stop playing.", "leave", "leave", "playing"),
  scenario("keep timer", "Tell me a joke while I wait.", "talk", "keep", "pending", "keep"),
  scenario("cancel timer", "Cancel that please.", "talk", "withdraw", "pending", "withdraw"),
  scenario("replace timer", "Make that four minutes.", "delegate", "replace", "pending", "replace"),
];

export function label({ plan, edit }: TurnIntent) {
  if (edit) return edit;
  switch (plan.kind) {
    case "work":
      return "delegate";
    case "game":
      return plan.game;
    case "round":
      return plan.move === "leave" ? "leave" : plan.move === "restart" ? "questions" : "move";
    case "timer":
      return "timer_set";
    case "talk":
    case "uncertain":
      return "chat";
    default:
      return plan.kind;
  }
}
