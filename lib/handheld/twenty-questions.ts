import { resolveCorrection, planTwentyQuestions, requestSolMove } from "./twenty-questions-planner";
import type { RoundIntent } from "./turn-intent";
import {
  answerReliability,
  fitsSpelling,
  information,
  nameKey,
  positiveProbability,
  questionKey,
  recall,
  spellingClues,
  yesNoReply,
} from "./twenty-questions-evidence";
export { planTwentyQuestions };

export type Move = { kind: "ask" | "guess"; text: string; answer?: string };
type Forecast = { weights: number[]; outcomes: number[] };
export type Round = {
  player?: "sol-category";
  phase: "ready" | "playing" | "reveal" | "won" | "ended";
  moves: Move[];
  candidates: string[];
  forecast?: Forecast;
  topics?: string[];
};
export type GameView = { gamePhase: Round["phase"] | "guess" | "off"; gameCount: number; gameText: string };
type Result = { round: Round | null; text: string; view: GameView };
export type Planner = (
  moves: Move[],
  candidates: string[],
  signal: AbortSignal,
  topics?: string[],
  spelling?: ReturnType<typeof spellingClues>,
  profile?: string,
) => Promise<unknown>;

export function gameView(round: Round): GameView {
  const current = round.moves.at(-1);
  if (round.phase === "ready") return { gamePhase: "ready", gameCount: 0, gameText: "Think of anything!" };
  if (round.phase === "reveal")
    return { gamePhase: "reveal", gameCount: round.moves.length, gameText: "What was it?" };
  if (round.phase === "won" || round.phase === "ended") {
    return {
      gamePhase: round.phase,
      gameCount: round.moves.length,
      gameText: round.phase === "won" ? "I guessed it!" : "Good game!",
    };
  }
  return {
    gamePhase: current?.kind === "guess" ? "guess" : "playing",
    gameCount: round.moves.length,
    gameText: current!.text,
  };
}

function show(round: Round, text = gameView(round).gameText): Result {
  return { round, text, view: gameView(round) };
}
function finish(round: Round, won: boolean): Result {
  return show(
    { ...round, phase: won ? "won" : "ended" },
    won ? "I guessed it! That was a good one." : "You stumped me! Thanks for playing.",
  );
}

export function roundFinished(phase?: string) {
  return phase === "won" || phase === "ended";
}

export const questionsOff: GameView = { gamePhase: "off", gameCount: 0, gameText: "" };

export function stopTwentyQuestions(): Result {
  return { round: null, text: "Okay, let's take a break.", view: questionsOff };
}

// The board's bitmap font covers printable English. Normalize common proper
// names and typographic punctuation before comparing or displaying them.
function boardText(value: unknown, max: number) {
  if (typeof value !== "string") return;
  const text = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'")
    .replace(/[–—]/g, "-")
    .trim();
  if (text.length >= 2 && text.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9 ,.'-]*\??$/.test(text)) return text;
}
function choose(raw: unknown, moves: Move[]) {
  if (!raw || typeof raw !== "object" || !("candidates" in raw) || !Array.isArray(raw.candidates)) return;
  const guessed = new Set(moves.filter((m) => m.kind === "guess").map((m) => nameKey(m.text)));
  const names = raw.candidates.slice(0, 16);
  const scores = "weights" in raw && Array.isArray(raw.weights) ? raw.weights : [];
  const entries: { name: string; score: number; index: number }[] = [];
  for (const [index, value] of names.entries()) {
    const name = boardText(value, 44);
    if (!name || name.includes("?") || guessed.has(nameKey(name))) continue;
    guessed.add(nameKey(name));
    const score = scores[index];
    entries.push({
      name: name.replace(/^(A|An|The) /, (article) => article.toLowerCase()),
      index,
      score: typeof score === "number" && Number.isFinite(score) && score > 0 ? Math.min(score, 100) : 1,
    });
  }
  if (!entries.length) return;
  entries.sort((a, b) => b.score - a.score);
  const outside =
    "other" in raw && typeof raw.other === "number" && Number.isFinite(raw.other)
      ? Math.max(0, Math.min(100, raw.other))
      : 0;
  const total = entries.reduce((sum, e) => sum + e.score, outside);
  const weights = entries.map((e) => e.score / total);
  const candidates = entries.map((e) => e.name);
  const guess: Move = { kind: "guess", text: "Is it " + candidates[0] + "?" };
  const asked = new Set(moves.map((m) => questionKey(m.text)));
  const count = moves.length;
  // One word clue can distinguish overlapping concepts late in a round. A child
  // who is unsure can answer as usual, without ruling anything out.
  const questions: { text?: unknown; outcomes?: unknown; yes?: unknown; maybe?: unknown; poolGain?: number }[] =
    "questions" in raw && Array.isArray(raw.questions)
      ? raw.questions.filter((q) => q && typeof q === "object").slice(0, 8)
      : [];
  if (count >= 12 && count < 17 && candidates.length >= 3 && !moves.some((m) => /its name/i.test(m.text))) {
    const keys = candidates.map(nameKey);
    const letters = [...new Set(keys.map((k) => k[0]))].filter((c) => /^[a-z]$/.test(c));
    const clues = [
      {
        text: "Is its name two or more words, like ice cream?",
        yes: candidates.filter((_, i) => keys[i].includes(" ")),
      },
      ...letters.map((letter) => ({
        text: "Does its name start with the letter " + letter.toUpperCase() + "?",
        yes: candidates.filter((_, i) => keys[i].startsWith(letter)),
      })),
    ];
    questions.push(
      ...clues.filter((q) => q.yes.length && q.yes.length < keys.length).map((q) => ({ ...q, maybe: [] })),
    );
  }
  const hasLibrary = questions.some((q) => typeof q.poolGain === "number");
  let best: { move: Move; forecast: Forecast; gain: number } | undefined;
  for (const q of questions) {
    const text = boardText(q?.text, 54);
    if (!text?.endsWith("?") || asked.has(questionKey(text)) || guessed.has(nameKey(text))) continue;
    const named = Array.isArray(q.yes) && Array.isArray(q.maybe);
    const yes = new Set<string>(
      Array.isArray(q.yes) ? q.yes.filter((n: unknown) => typeof n === "string").map(nameKey) : [],
    );
    const maybe = new Set<string>(
      Array.isArray(q.maybe) ? q.maybe.filter((n: unknown) => typeof n === "string").map(nameKey) : [],
    );
    const row = Array.isArray(q.outcomes)
      ? q.outcomes
      : typeof q.outcomes === "string"
        ? [...q.outcomes.toUpperCase().replace(/[ ,|]/g, "")]
        : [];
    const outcomes = entries.map((e) => {
      if (!named) return positiveProbability(row.length === names.length ? row[e.index] : "?");
      const key = nameKey(e.name);
      return positiveProbability(maybe.has(key) ? "?" : yes.has(key) ? "Y" : "N");
    });
    const localGain = answerReliability(text) * information(weights, outcomes, outside / total);
    // Early turns should also distinguish things that did not make the model's shortlist.
    const libraryShare = moves.length < 11 ? 0.56 : 0.32;
    const poolGain = typeof q.poolGain === "number" ? q.poolGain : 0;
    const gain = hasLibrary ? (1 - libraryShare) * localGain + libraryShare * poolGain : localGain;
    if (!best || gain > best.gain)
      best = { move: { kind: "ask", text }, forecast: { weights, outcomes }, gain };
  }
  const specific = moves.some((m) => (m.answer?.split(/\s+/).length ?? 0) >= 5);
  const threshold = count >= 14 ? 0.23 : count >= 10 ? 0.33 : count >= 6 ? 0.48 : 0.72;
  const confident = scores.length ? weights[0] >= threshold : "strong" in raw && raw.strong === true;
  const rejectedLastGuess =
    moves.at(-1)?.kind === "guess" && (moves.at(-1)?.answer?.split(/\s+/).length ?? 0) < 5;
  if (!best || count >= 17 || ((count >= 4 || specific) && confident && !rejectedLastGuess))
    return { move: guess, candidates };
  return { move: best.move, candidates, forecast: best.forecast };
}

// Propagate the last question's prediction through the actual answer before
// offering survivors to the next planner. Never eliminate on one fuzzy clue.
function survivors(round: Round, answer: string) {
  const prediction = round.forecast;
  if (
    !prediction ||
    prediction.weights.length !== round.candidates.length ||
    prediction.outcomes.length !== round.candidates.length
  )
    return round.candidates;
  const reply = yesNoReply(answer);
  return round.candidates
    .map((name, i) => {
      const p = prediction.outcomes[i];
      return { name, weight: prediction.weights[i] * (reply === undefined ? 1 : reply ? p : 1 - p) };
    })
    .sort((a, b) => b.weight - a.weight)
    .map((item) => item.name);
}

function openingFork(moves: Move[]) {
  const last = moves.at(-1)!;
  const yes = yesNoReply(last.answer ?? "");
  if (yes === undefined) return;
  switch (last.text) {
    case "Is it a living thing?":
      return yes ? "Is it a real animal?" : "Could you touch it in real life?";
    case "Is it a real animal?":
      return yes ? "Does it spend most of its life in water?" : "Is it a plant?";
    case "Is it a person?":
      return yes ? "Is it one particular person with a name?" : undefined;
    case "Is it one particular person with a name?":
      return yes ? "Are they famous for making music?" : undefined;
    case "Are they famous for making music?":
      return yes ? undefined : "Does this person exist in real life?";
    case "Does this person exist in real life?":
      return yes ? undefined : "Is this character best known from a movie?";
    case "Is it a plant?":
      return yes ? undefined : "Is it a person?";
    case "Does it spend most of its life in water?":
      return yes ? "Is it usually bigger than a person?" : "Is it usually bigger than a dog?";
    case "Is it usually bigger than a person?":
      return yes ? "Does it come to the surface to breathe air?" : "Does it have fins?";
    case "Does it come to the surface to breathe air?":
      return yes ? "Does it breathe through a blowhole on its head?" : undefined;
    case "Is it usually bigger than a dog?":
      return yes ? "Does it have fur or hair?" : "Can it fly?";
    case "Could you touch it in real life?":
      return yes ? "Did people make it?" : "Is it from a story or a game?";
    case "Did people make it?":
      return yes ? "Can you carry it in your hands?" : "Is it something people eat?";
    case "Can you carry it in your hands?":
      return yes ? "Is it something people eat?" : "Is it a building or a landmark?";
    case "Is it a building or a landmark?":
      return yes ? undefined : "Can people ride in or on it?";
    case "Is it something people eat?":
      if (yes) return "Does it grow on a plant?";
      return moves.some((m) => m.text === "Can you carry it in your hands?")
        ? "Is it mainly used for fun?"
        : undefined;
    case "Is it mainly used for fun?":
      return yes ? "Is it used for a sport?" : "Do kids often use it at school?";
    case "Is it from a story or a game?":
      return yes ? "Is it a character?" : "Is it a feeling or an idea?";
    case "Is it a character?":
      return yes ? "Is it best known from a video game?" : "Does it come from a video game?";
    case "Does it come from a video game?":
      return yes ? "Is building things a big part of that game?" : undefined;
    case "Do kids often use it at school?":
      return yes ? undefined : "Is it mainly used around the house?";
    case "Is it mainly used around the house?":
      return yes ? "Is it used to keep something clean?" : undefined;
    case "Is it a feeling or an idea?":
      return yes ? "Is it an emotion a person can feel?" : "Can you see it with your eyes?";
    case "Is it an emotion a person can feel?":
      return yes ? "Does it usually feel good?" : "Is it an idea used in math or counting?";
    case "Is it an idea used in math or counting?":
      return yes ? "Is it a number?" : undefined;
    case "Is it a number?":
      return yes ? "Is it a whole number, like two or ten?" : undefined;
    case "Can you see it with your eyes?":
      return yes ? "Do you see it in the sky?" : "Can you hear it?";
  }
}

async function nextSolMove(moves: Move[], signal: AbortSignal, profile?: string): Promise<Move | undefined> {
  const used = new Set(moves.map((m) => nameKey(m.text)));
  for (const retry of [false, true]) {
    const raw = await requestSolMove(moves, signal, retry, profile);
    if (!raw || typeof raw !== "object" || !("kind" in raw) || !("text" in raw)) continue;
    const { kind } = raw;
    const text = boardText(raw.text, 54);
    if (!text?.endsWith("?") || used.has(nameKey(text))) continue;
    if (kind === "guess" && /^Is it .+\?$/i.test(text)) return { kind, text };
    if (kind === "ask" && moves.length < 19) return { kind, text };
  }
}

async function advanceSol(
  round: Round,
  previous: Round,
  signal: AbortSignal,
  profile?: string,
): Promise<Result> {
  try {
    const move = await nextSolMove(round.moves, signal, profile);
    if (move) {
      round.moves.push(move);
      return show(round);
    }
  } catch {
    signal.throwIfAborted();
  }
  return show(
    previous,
    previous.phase === "ready"
      ? "I lost my train of thought. Can you say ready again?"
      : "I lost my train of thought. Can you say your last answer again?",
  );
}

function clarifyAnswer(round: Round, revision = false) {
  if (revision) return show(round, "Which answer should I change, and what should it be?");
  const question = round.moves.at(-1)!;
  // A child may have missed the guess itself. Keep it audible as well as
  // visible without treating an unclear reply as a win or spending a move.
  return show(round, question.kind === "guess" ? question.text : "I missed that. " + question.text);
}

async function applyAnswer(
  previous: Round,
  input: string,
  intent: Extract<RoundIntent, object>,
  signal: AbortSignal,
  profile?: string,
) {
  const count = previous.moves.length;
  const { prompt, meaning } = intent;
  const view = gameView(previous);
  if (view.gamePhase !== prompt.gamePhase || count !== prompt.gameCount || view.gameText !== prompt.gameText)
    return show(previous);
  const revision = meaning === "revision";
  let result;
  if (revision) {
    // Bound the optional reading independently of the existing planner.
    const check = AbortSignal.any([signal, AbortSignal.timeout(3800)]);
    try {
      result = await resolveCorrection(previous.moves, input, check, profile);
    } catch {
      signal.throwIfAborted();
    }
  } else result = { number: count, meaning };
  if (!result) return clarifyAnswer(previous, true);
  const round = structuredClone(previous);
  const target = round.moves[result.number - 1];
  const correcting = result.number < count;
  if ((target.kind === "guess") !== (result.meaning === "correct" || result.meaning === "wrong"))
    return clarifyAnswer(previous, revision);
  if (result.meaning === "correct") {
    // Only the immediately preceding rejected guess can be taken back.
    if (correcting && result.number !== count - 1) return clarifyAnswer(previous, true);
    if (correcting) round.moves.pop();
    return finish(round, true);
  }
  target.answer = input.trim().slice(0, 300);
  // Replace the pending question in its existing slot, retaining all
  // other answers. The new question is still subject to the move limit.
  if (correcting) round.moves.pop();
  if (round.moves.length >= 20) {
    round.phase = "reveal";
    return show(round, "You stumped me! What was it?");
  }
  return advanceSol(round, previous, signal, profile);
}

export function startTwentyQuestions(
  player: "legacy" | "sol-category" = process.env.TWENTY_QUESTIONS_ENGINE === "legacy"
    ? "legacy"
    : "sol-category",
): Result {
  return show(
    { ...(player === "sol-category" && { player }), phase: "ready", moves: [], candidates: [] },
    "Let’s play Twenty Questions! Think of anything. Say ready when you’ve got it.",
  );
}

export async function playTwentyQuestions(
  previous: Round | null,
  input: string,
  signal: AbortSignal,
  plan: Planner = planTwentyQuestions,
  profile?: string,
  intent?: RoundIntent,
): Promise<Result | undefined> {
  if (!previous) return intent === "restart" ? startTwentyQuestions() : undefined;
  const finished = roundFinished(previous.phase);
  if (intent === "leave") return stopTwentyQuestions();
  if (intent === "restart") return startTwentyQuestions(previous.player ?? "legacy");
  if (finished) return;
  const round = structuredClone(previous);
  const count = round.moves.length;
  if (round.phase === "reveal") return finish(round, false);
  if (intent === "repeat")
    return show(round, round.phase === "ready" ? "Think of anything and say ready." : undefined);
  if (round.phase === "ready") {
    if (intent !== "ready") return show(round, "Take your time. Say ready when you've picked something.");
    round.phase = "playing";
    if (round.player) return advanceSol(round, previous, signal, profile);
    round.moves.push({ kind: "ask", text: "Is it a living thing?" });
    return show(round);
  }
  if (intent === "wait") return show(previous, "Take your time.");
  if (intent === "hold") return clarifyAnswer(previous);
  if (round.player)
    return typeof intent === "object"
      ? applyAnswer(previous, input, intent, signal, profile)
      : clarifyAnswer(previous);

  // The legacy player still chooses its own questions. It receives the
  // same explicit turn and current prompt as the default player.
  const current = round.moves[count - 1];
  if (typeof intent === "object") {
    const view = gameView(previous);
    if (
      view.gameCount !== intent.prompt.gameCount ||
      view.gameText !== intent.prompt.gameText ||
      view.gamePhase !== intent.prompt.gamePhase
    )
      return show(previous);
    if (intent.meaning === "revision" && count > 1) {
      round.moves[count - 2].answer = input.trim().slice(0, 300);
      round.candidates = [];
      delete round.forecast;
      delete round.topics;
      return show(round, "Got it. " + current.text);
    }
    if (current.kind === "guess" && intent.meaning === "correct") return finish(round, true);
    if (current.kind === "guess" && intent.meaning !== "wrong") return clarifyAnswer(previous);
  }
  current.answer = input.trim().slice(0, 300);
  if (count >= 20) {
    round.phase = "reveal";
    return show(round, "You stumped me! What was it?");
  }
  const opening = count < 9 && openingFork(round.moves);
  if (opening && !round.moves.some((m) => m.text === opening)) {
    delete round.forecast;
    round.moves.push({ kind: "ask", text: opening });
    return show(round);
  }
  const remaining = survivors(round, input);
  let choice;
  try {
    const raw = await plan(round.moves, remaining, signal, round.topics, undefined, profile);
    choice = choose(raw, round.moves);
    if (choice && raw && typeof raw === "object" && "topics" in raw && Array.isArray(raw.topics)) {
      round.topics = raw.topics.filter((v: unknown) => typeof v === "string" && v.length <= 64).slice(0, 3);
    }
  } catch {
    signal.throwIfAborted();
  }
  if (!choice && count >= 17) choice = choose({ candidates: remaining }, round.moves);
  if (!choice) return show(previous, "I lost my train of thought. Can you say your last answer again?");
  if (choice.move.kind === "guess") {
    const clues = spellingClues(round.moves);
    if (clues.length && !fitsSpelling(choice.move.text, clues)) {
      const oldGuesses = new Set(round.moves.filter((m) => m.kind === "guess").map((m) => nameKey(m.text)));
      const eligible = (name: string) => !oldGuesses.has(nameKey(name)) && fitsSpelling(name, clues);
      const alternatives = [...choice.candidates, ...remaining].filter(eligible);
      if (!alternatives.length) {
        try {
          const revised = choose(
            await plan(round.moves, [], signal, round.topics, clues, profile),
            round.moves,
          );
          if (revised) alternatives.push(...revised.candidates.filter(eligible));
        } catch {
          signal.throwIfAborted();
        }
      }
      if (!alternatives.length) {
        const library = recall(round.moves, round.topics ?? [], remaining);
        alternatives.push(...Object.values(library.reminders).flat().filter(eligible));
      }
      const next = alternatives.map((name) => boardText(name, 44)).find(Boolean);
      if (next) {
        choice.move = { kind: "guess", text: "Is it " + next + "?" };
        choice.candidates = [...new Set([...alternatives, ...choice.candidates])].slice(0, 16);
      }
    }
  }
  round.moves.push(choice.move);
  round.candidates = choice.candidates;
  round.forecast = choice.forecast;
  return show(round);
}
