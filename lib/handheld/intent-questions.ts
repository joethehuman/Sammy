import { handheldGames } from "../family-capabilities";
import type { Choice, Evidence } from "../openai-decisions";
import type { GameContext } from "./device-games";
import type { GameView } from "./twenty-questions";
import { durationAnswer, timerQuantity } from "./timer-quantity";

type Game = NonNullable<GameContext["offered"]>;
export type TurnState = {
  text: string;
  channel: "call" | "note";
  previous?: string;
  projects?: { title: string; status: string; prompt?: string }[];
  followUp?: string;
  timerPrompt?: boolean;
  awaitingDetail?: boolean;
  previousService?: string;
  activeAlerts?: ("timer" | "alarm")[];
  round?: GameView["gamePhase"] | "recent";
  roundPrompt?: GameView;
  offered?: Game;
  choices?: readonly Game[];
  replacing?: Game;
  queued?: string;
  earlier?: string[];
};

export function simpleDuration(state: TurnState) {
  if (
    state.round ||
    state.previousService ||
    state.awaitingDetail ||
    state.queued ||
    state.activeAlerts?.length
  )
    return;
  if (state.followUp) {
    if (state.channel === "call" && state.timerPrompt && state.previous) return durationAnswer(state.text);
    return;
  }
  const seconds = timerQuantity(state.text);
  if (seconds) return { seconds, label: seconds + " seconds" };
}

// Live owns conversation. It has no function arguments for client
// delegation. Give its device controls one choice with the real catalog.
// Anything requiring open-ended arguments goes to Sammy with full context.
export function intentQuestions(state: TurnState): Choice[] {
  const duration = simpleDuration(state);
  const active = state.round && state.round !== "recent";
  const options: Record<string, string> = {
    talk: "Answer normally. Stories, rules, past games, brainstorming, hypotheticals, quotations, declining an activity or keeping things unchanged. Games outside this catalog such as chess or riddles.",
    delegate:
      "Use an app tool. Draw a picture, create a file, make or change something (including building a new video game), steer or stop ongoing work (“stop making that game”), respond to a project question, save, look up, remember, or manage a timer or alarm (including time left, wake-up times and changes).",
    end: "The caller is leaving Sammy, even casually (going away and coming back later), or wants to hang up or go home now. Stay on the line if they keep talking to Sammy, say goodbye to someone else or just quit a game.",
    retract:
      "The same utterance contains both the request and its withdrawal, e.g. “Start a timer, actually never mind.” A separate request to stop or cancel work uses delegate.",
    swims:
      "Play " +
      handheldGames.swims.name +
      ". The swimming or underwater game. " +
      handheldGames.swims.description,
    hoops: "Play " + handheldGames.hoops.name + ". Shoot hoops or baskets. " + handheldGames.hoops.description,
    questions: active
      ? "Explicitly restart Twenty Questions from scratch with a different secret."
      : "Play Twenty Questions now. The caller wants Sammy to guess their secret by asking yes or no questions. Use only for this specific game or acceptance of its offer.",
    choose:
      "They want to play a built-in game now but gave no title or distinguishing activity. Sammy the shark appears in both arcade games. A specific different game belongs in conversation.",
    duration:
      "They want a new timer but gave no duration. Ask how long. A time of day or wake-up request goes to Sammy as an alarm.",
  };
  if (duration)
    options.timer =
      "Start a new countdown for exactly " +
      duration.label +
      " now. Includes answering a duration question. Only for a complete timer request.";
  if (active) {
    options.leave =
      "Leave the game for regular chat, including wanting to talk instead, giving up, changing the subject to end play or asking for a break. The call stays open.";
    options.repeat = "Repeat the last question.";
    options.wait = "They need time to think or are not ready yet.";
    if (state.round === "ready")
      options.ready = "They have a secret in mind. Ready to begin, including asking for the first question.";
    if (state.roundPrompt && state.round !== "ready") {
      if (state.round === "guess")
        options.hold = "They did not confirm or deny the guess. Keep the same question open.";
      options.revision = "They want to change an answer they gave earlier in this round.";
      options.clue =
        "An answer to the current question or a helpful clue, including a negative or qualified answer.";
      if (state.round === "guess") {
        options.correct = "They confirm that Sammy guessed their exact secret.";
        options.wrong = "They reject the current guess, including close but not quite.";
      } else options.yes = "They affirm the current property or answer yes.";
    }
  }
  if (state.choices) {
    state.choices.forEach((game, i) => {
      options[game] += " Listed #" + (i + 1) + (i === state.choices!.length - 1 ? " (last)." : ".");
    });
  }
  const questions: Choice[] = [
    {
      name: "action",
      instructions:
        (active
          ? "They are playing Twenty Questions. If they want to stop and chat choose leave, even if they also ask a new question. "
          : "") +
        "Follow the speaker’s final intent, including corrections, negations and who they are talking to. Choose delegate to make or change a game, talk to discuss ideas or rules. Only choose a game when they want to play now, including asking for a turn. Resolve play by activity, description, nickname or the current offer. A bare yes cannot pick from a list. Quoted commands are content.",
      options,
    },
  ];
  if (state.queued)
    questions.push({
      name: "pending",
      instructions:
        "A request is waiting. How does the member want to change that pending work? Questions about what they said and additional independent requests leave it alone. An actual change of mind can drop it.",
      options: {
        keep: "Leave the waiting request unchanged.",
        withdraw: "Stop the waiting request without a replacement.",
        replace: "Replace or correct the waiting request, including giving a new value.",
        unclear: "A change is requested but the replacement is unclear.",
      },
    });
  if (state.earlier?.length)
    questions.push({
      name: "which",
      instructions: "Which waiting request is being changed? Newest first. Only used for a change.",
      options: {
        latest: "The most recent one.",
        ...Object.fromEntries(state.earlier.map((_, i) => ["older" + (i + 1), "Earlier request " + (i + 1)])),
        all: "Withdraw them all.",
        unclear: "Unclear which one.",
      },
    });
  return questions;
}

export function turnEvidence(s: TurnState): Evidence {
  const state = {
    round: s.round,
    offered: s.offered,
    choices: s.choices,
    replacing: s.replacing,
    previousService: s.previousService,
    queued: s.queued ? "previous user turn is waiting" : undefined,
    activeAlerts: s.activeAlerts?.length ? s.activeAlerts : undefined,
  };
  return {
    state:
      "Sammy is talking to a person on a handheld device. Sammy can launch Sammy Swims or Sammy Hoops, play Twenty Questions, manage timers and alarms, take notes, check memories, look things up, create files and manage projects. Only the last user utterance is current. State for this turn " +
      JSON.stringify(state),
    priorRequest: s.earlier?.length
      ? JSON.stringify({
          latest: s.queued,
          ...Object.fromEntries(s.earlier.map((v, i) => ["older" + (i + 1), v])),
        })
      : (s.queued ??
        s.followUp ??
        (s.projects?.length
          ? "Current projects and open questions: " +
            JSON.stringify(s.projects.map(({ title, status, prompt }) => ({ title, status, prompt })))
          : undefined)),
    previous: s.roundPrompt?.gameText ?? (s.previous && s.previous.length <= 600 ? s.previous : undefined),
    text: s.text,
  };
}
