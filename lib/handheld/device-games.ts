import { handheldGames } from "../family-capabilities";

const games = {
  hoops: {
    ...handheldGames.hoops,
    offer: "Do you want to play Sammy Hoops, the basketball game?",
    decline: "Okay, we can play Sammy Hoops another time.",
    playAction: "play_hoops",
    offerAction: "offer_hoops",
    acceptAction: "accept_hoops",
    declineAction: "decline_hoops",
    instructions:
      "Use play_hoops for Sammy Hoops, the basketball game, including “let’s shoot some hoops”. A request to shoot baskets on the device is enough to play. Handle real-world basketball normally.",
  },
  swims: {
    ...handheldGames.swims,
    offer: "Do you want to play Sammy Swims?",
    decline: "Okay, we can play another time.",
    playAction: "play_swims",
    offerAction: "offer_swims",
    acceptAction: "accept_swims",
    declineAction: "decline_swims",
    instructions:
      "Use play_swims for Sammy Swims or the game where the shark dodges fish. Swimming or underwater play identifies this game. Handle real-world swimming normally.",
  },
  questions: {
    ...handheldGames.questions,
    offer: "Do you want to play Twenty Questions?",
    decline: "Okay, we can play Twenty Questions another time.",
    playAction: "play_twenty_questions",
    offerAction: "offer_twenty_questions",
    acceptAction: "accept_twenty_questions",
    declineAction: "decline_twenty_questions",
    instructions:
      "Use play_twenty_questions for Twenty Questions by name or description, where you guess their secret with yes-or-no questions. A request for the guessing game identifies this game. Handle casual guesses, quizzes and riddles normally.",
  },
} as const;

type Game = keyof typeof games;
const gameIds = Object.keys(games) as Game[];
type GameDefinition = (typeof games)[Game];
export type GameAction = GameDefinition["playAction" | "offerAction" | "acceptAction" | "declineAction"];
export type GameReceipt = GameDefinition["offerAction" | "declineAction"];
export type DeviceProgram = "sammy_swims" | "sammy_hoops";
export type GamePrompt = { offered: Game } | { choosing: true; choices?: readonly Game[] };
export type GameContext = {
  swims: boolean;
  questions: boolean;
  hoops?: boolean;
  programsUnreported?: boolean;
  offered?: Game;
  declined?: Game;
  choices?: readonly Game[];
  replacing?: Game;
  questionsRound?: "active" | "recent";
};

export function deviceProgramCapabilities(header: string | string[] | undefined, drainAck: boolean) {
  const names = new Set(typeof header === "string" && header.length <= 128 ? header.split(/[,\s]+/) : []);
  return { swims: drainAck && names.has("sammy_swims"), hoops: drainAck && names.has("sammy_hoops") };
}

// All voice paths draw availability and descriptions from this registry.
// Older devices can try these launches without reporting their installed programs.
export const boardGames: GameContext = { swims: true, hoops: true, questions: true, programsUnreported: true };

// Use the list actually presented by the app in the corresponding turn.
// Speech from an unrelated reply never creates an invitation.
export function gameInvitation(prompt: GamePrompt, context: GameContext) {
  if ("offered" in prompt) return context[prompt.offered] ? prompt : undefined;
  return { choices: (prompt.choices ?? gameIds).filter((id) => context[id]) };
}

export function gameCatalog(context: GameContext) {
  return gameIds.filter((id) => context[id]).map((id) => `${games[id].name} (${games[id].description})`);
}

export function handheldGameGuidance(context: GameContext) {
  if (context.programsUnreported) {
    return "Twenty Questions is available in this conversation. This device did not report its installed games. The member can check Games on the device or ask to open a game.";
  }
  const catalog = gameCatalog(context);
  return catalog.length
    ? "Built-in games available on this device: " + catalog.join(", ") + "."
    : "This device reports no playable games.";
}

export function gameInstructions(context: GameContext) {
  const lines = [
    "Start the matching game immediately when the member asks to play it. Resolve informal names, activities and approximate speech from the available games. Only offer a choice if there is no clear match. Never simulate a built-in round or announce a launch. Handle word games, informational questions, quotations, hypotheticals and negations in conversation.",
  ];
  for (const id of ["swims", "questions", "hoops"] as const) {
    if (context[id]) lines.push(games[id].instructions);
  }
  if (context.offered) {
    const game = games[context.offered];
    lines.push(
      `Sammy just asked whether to play ${game.name}. Choose ${game.acceptAction} for assent and ${game.declineAction} for refusal. Handle a change of subject normally.`,
    );
  } else {
    lines.push(
      "There is no outstanding invitation. Never take assent alone as permission to launch based on older history.",
    );
    if (context.declined)
      lines.push(`They just declined ${games[context.declined].name}. Leave it there unless they ask to play.`);
  }
  return lines.join(" ") + "\n" + handheldGameGuidance(context);
}

export function gameActions(context?: GameContext): GameAction[] {
  const actions: GameAction[] = [];
  for (const id of ["swims", "questions", "hoops"] as const) {
    if (!context?.[id]) continue;
    const game = games[id];
    actions.push(game.playAction, game.offerAction);
    if (context.offered === id) actions.push(game.acceptAction, game.declineAction);
  }
  return actions;
}

export function readGameAction(kind: unknown, context?: GameContext) {
  return gameActions(context).find((action) => action === kind);
}

export function gameForLaunch(action?: GameAction) {
  return gameIds.find((id) => action === games[id].playAction || action === games[id].acceptAction);
}

// Use the same catalog and availability as the action parser. The model
// cannot substitute an installed game for one the member actually named.
export function gameSelection(
  game: Game | "choose",
  context: GameContext,
): { action?: GameAction; clarification?: string; prompt?: GamePrompt } {
  if (game === "choose") return gameChoice(context);
  // The turn planner already bound any assent to the heard offer.
  const action = readGameAction(games[game].playAction, context);
  return action ? { action } : { clarification: "That game isn’t available on this device." };
}

export function gameReply(action: GameAction): {
  text?: string;
  receipt?: GameReceipt;
  program?: DeviceProgram;
  startRound?: boolean;
  prompt?: GamePrompt;
} {
  for (const id of gameIds) {
    const game = games[id];
    if (action === game.offerAction)
      return { text: game.offer, receipt: game.offerAction, prompt: { offered: id } };
    if (action === game.declineAction) return { text: game.decline, receipt: game.declineAction };
  }
  if (action === "play_twenty_questions" || action === "accept_twenty_questions") return { startRound: true };
  if (action === "play_hoops" || action === "accept_hoops")
    return { text: "Let’s play Sammy Hoops!", program: "sammy_hoops" };
  return { text: "Let’s play Sammy Swims!", program: "sammy_swims" };
}

// Keep the named game in the conversation. Its title screen teaches the controls.
export function launchCue(program: DeviceProgram) {
  return program === "sammy_hoops" ? "You’re on!" : "Let’s play!";
}

// Only the latest fully played reply in this Talk can authorize a confirmation.
export function gamesForTalk(
  swims: boolean,
  questions: boolean,
  lastAnswer: () => { answer: string } | undefined,
  hoops = false,
) {
  let consumed: ReturnType<typeof lastAnswer>;
  return (consume = false): GameContext | undefined => {
    if (!swims && !questions && !hoops) return;
    const context: GameContext = { swims, questions, ...(hoops ? { hoops } : {}) };
    const last = lastAnswer();
    if (!last || last === consumed) return context;
    for (const id of ["swims", "questions", "hoops"] as const) {
      if (!context[id]) continue;
      if (last.answer === games[id].offerAction) context.offered = id;
      if (last.answer === games[id].declineAction) context.declined = id;
    }
    if (consume && (context.offered || context.declined)) consumed = last;
    return context;
  };
}

export function gameChoice(context: GameContext): { clarification: string; prompt?: GamePrompt } {
  if (context.programsUnreported)
    return { clarification: "Which game? You can check Games on the device for the titles." };
  const ids = gameIds.filter((id) => context[id]);
  if (!ids.length) return { clarification: "There are no games available on this device." };
  if (ids.length === 1) return { clarification: games[ids[0]].offer, prompt: { offered: ids[0] } };
  const list = new Intl.ListFormat("en", { type: "disjunction" }).format(ids.map((id) => games[id].name));
  return { clarification: "Which one, " + list + "?", prompt: { choosing: true, choices: ids } };
}
