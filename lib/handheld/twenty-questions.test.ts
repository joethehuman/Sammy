import assert from "node:assert/strict";
import test from "node:test";
import { createTwentyQuestionsPlanner } from "./twenty-questions-planner";
import {
  confirmedSubject,
  subjectWeight,
  positiveProbability,
  recall,
  supportedGuess,
  yesNoReply,
} from "./twenty-questions-evidence";
import topics from "./twenty-questions-topics.json";
import {
  playTwentyQuestions,
  startTwentyQuestions,
  gameView,
  type Move,
  type Planner,
  type Round,
} from "./twenty-questions";

const signal = new AbortController().signal;
const shouldNotPlan: Planner = async () => {
  throw new Error("unexpected planner call");
};
const start = async () => startTwentyQuestions("legacy");
test("only the selected game action can start a round", async () => {
  assert.equal(await playTwentyQuestions(null, "Play 20 Questions", signal, shouldNotPlan), undefined);
  assert.equal((await start()).view.gameCount, 0);
});

test("counts only moves, keeps the original clues, chooses a split and accepts corrections", async () => {
  const first = await playTwentyQuestions(
    (await start()).round,
    "I'm ready",
    signal,
    undefined,
    undefined,
    "ready",
  );
  assert.equal(first?.view.gameCount, 1);
  const second = await playTwentyQuestions(first!.round, "No, it has wheels.", signal, async (moves) => {
    assert.equal(moves[0].answer, "No, it has wheels.");
    return {
      candidates: ["a skateboard", "a car", "a train", "a scooter"],
      strong: false,
      questions: [
        { text: "Is it a living thing?", outcomes: "YYNN" },
        { text: "Does it have wheels?", outcomes: "YYYY" },
        { text: "Does it have a motor?", outcomes: "NYYN" },
      ],
    };
  });
  assert.equal(second?.view.gameText, "Does it have a motor?");
  assert.equal(second?.view.gameCount, 2);
  const repeat = await playTwentyQuestions(
    second!.round,
    "Ask that again.",
    signal,
    undefined,
    undefined,
    "repeat",
  );
  assert.deepEqual(repeat?.round, second?.round);
  const correction = await playTwentyQuestions(
    second!.round,
    "Wait, I meant yes",
    signal,
    undefined,
    undefined,
    { meaning: "revision", prompt: second!.view },
  );
  assert.equal(correction?.round?.moves[0].answer, "Wait, I meant yes");
  assert.equal(correction?.view.gameCount, 2);
  const failed = await playTwentyQuestions(second!.round, "sometimes", signal, async () => ({}));
  assert.deepEqual(failed?.round, second?.round);
  assert.equal(
    (await playTwentyQuestions(second!.round, "stop playing", signal, undefined, undefined, "leave"))?.round,
    null,
  );
});

test("new candidates can win, rejected guesses stay rejected, and twenty is a final guess", async () => {
  const ready = (await start()).round;
  const first = (await playTwentyQuestions(ready, "ready", signal, undefined, undefined, "ready"))!;
  const guess = (await playTwentyQuestions(first.round, "You break blocks with it", signal, async () => ({
    candidates: ["a pickaxe"],
    strong: true,
  })))!;
  assert.equal(guess.view.gamePhase, "guess");
  const specific = (await playTwentyQuestions(guess.round, "Close!", signal, async () => ({
    candidates: ["the pickaxe", "a diamond pickaxe"],
    strong: true,
  })))!;
  assert.equal(specific.view.gameText, "Is it a diamond pickaxe?");
  assert.equal(
    (
      await playTwentyQuestions(specific.round, "yes, you got it!", signal, undefined, undefined, {
        meaning: "correct",
        prompt: specific.view,
      })
    )?.view.gamePhase,
    "won",
  );
  const round: Round = {
    phase: "playing",
    candidates: [],
    moves: Array.from({ length: 19 }, () => ({ kind: "ask", text: "Is it blue?" })),
  };
  const final = (await playTwentyQuestions(round, "sometimes", signal, async () => ({
    candidates: ["a rainbow"],
    strong: false,
  })))!;
  assert.equal(final.view.gameCount, 20);
  assert.equal(final.view.gamePhase, "guess");
  const loss = (await playTwentyQuestions(final.round, "no", signal))!;
  assert.equal(loss.view.gamePhase, "reveal");
  assert.equal(loss.view.gameCount, 20);
  assert.equal((await playTwentyQuestions(loss.round, "a sunset", signal))?.round?.phase, "ended");
});

test("a quit action ends a round before ready or during a guess, a hold keeps it open", async () => {
  const guess: Round = {
    phase: "playing",
    player: "sol-category",
    candidates: [],
    moves: [{ kind: "guess", text: "Is it a kite?" }],
  };
  for (const round of [startTwentyQuestions().round!, guess]) {
    const result = await playTwentyQuestions(round, "Can we stop?", signal, shouldNotPlan, undefined, "leave");
    assert.equal(result?.view.gamePhase, "off");
    assert.equal(result?.round, null);
    assert.deepEqual(
      (await playTwentyQuestions(round, "What if I quit?", signal, shouldNotPlan, undefined, "hold"))?.round,
      round,
    );
  }
});

test("taking a break dismisses Twenty Questions during a round or after the result", async () => {
  const active: Round = {
    phase: "playing",
    player: "sol-category",
    candidates: [],
    moves: [{ kind: "guess", text: "Is it a rainbow?" }],
  };
  const won = await playTwentyQuestions(active, "Yes, you got it!", signal, shouldNotPlan, undefined, {
    meaning: "correct",
    prompt: gameView(active),
  });
  assert.equal(won?.round?.phase, "won");
  assert.equal(won?.view.gameCount, 1);
  for (const round of [active, won!.round]) {
    for (const phrase of [
      "Take a break.",
      "No, let's take a break.",
      "I'm done playing for now.",
      "Sammy, go back to the main screen.",
    ]) {
      const exit = await playTwentyQuestions(round, phrase, signal, shouldNotPlan, undefined, "leave");
      assert.equal(exit?.round, null);
      assert.equal(exit?.view.gamePhase, "off");
    }
  }
  assert.equal(await playTwentyQuestions(null, "Take a break.", signal, shouldNotPlan), undefined);
  assert.equal(await playTwentyQuestions(won!.round, "What is the weather?", signal, shouldNotPlan), undefined);
  const replay = await playTwentyQuestions(
    won!.round,
    "Let's play again.",
    signal,
    shouldNotPlan,
    undefined,
    "restart",
  );
  assert.equal(replay?.view.gamePhase, "ready");
  assert.equal(replay?.round?.player, active.player);
  assert.equal(replay?.view.gameCount, 0);
});

test("short replies narrow the domain before spending a guess and rich clues bypass the opening", async () => {
  const first = (await playTwentyQuestions(
    (await start()).round,
    "ready",
    signal,
    undefined,
    undefined,
    "ready",
  ))!;
  const next = (await playTwentyQuestions(first.round, "no", signal, shouldNotPlan))!;
  assert.equal(next.view.gameText, "Could you touch it in real life?");
  const proposed = await playTwentyQuestions(
    next.round,
    "Yes, it has a wooden deck and wheels",
    signal,
    async () => ({
      candidates: ["a skateboard", "a scooter"],
      questions: [{ text: "Does it have handlebars?", outcomes: "Y?N?" }],
    }),
  );
  assert.equal(proposed?.view.gamePhase, "playing");
  assert.equal(proposed?.view.gameCount, 3);
});

test("can replace the entire surviving shortlist with an accented proper name", async () => {
  const round: Round = {
    phase: "playing",
    candidates: ["a fox"],
    moves: [
      { kind: "ask", text: "Is it real?", answer: "no" },
      { kind: "ask", text: "Is it a character?", answer: "yes" },
      { kind: "ask", text: "Is it yellow?", answer: "yes" },
      { kind: "ask", text: "Does it use electricity?" },
    ],
  };
  const result = await playTwentyQuestions(round, "yes", signal, async (_, candidates) => {
    assert.deepEqual(candidates, ["a fox"]);
    return { candidates: ["a Pokémon", {}], strong: true };
  });
  assert.equal(result?.view.gameText, "Is it a Pokemon?");
});

test("scores uncertain outcomes by information and carries the observed likelihood into the next turn", async () => {
  const round: Round = { phase: "playing", candidates: [], moves: [{ kind: "ask", text: "Is it indoors?" }] };
  const next = (await playTwentyQuestions(round, "Sometimes", signal, async () => ({
    candidates: ["a drum", "a flute", "a bell", "a gong"],
    weights: [40, 35, 15, 10],
    other: 0,
    questions: [
      { text: "Is it used outside?", outcomes: "Y??N" },
      { text: "Do you blow into it?", outcomes: "NYNN" },
    ],
  })))!;
  assert.equal(next.view.gameText, "Do you blow into it?");
  const stored = JSON.parse(JSON.stringify(next.round)) as Round;
  for (const [answer, expected] of [
    ["yes", "a flute"],
    ["sometimes", "a drum"],
    ["no", "a drum"],
  ]) {
    let observed: string[] = [];
    await playTwentyQuestions(stored, answer, signal, async (_, names) => {
      observed = names;
      return { candidates: ["a trumpet"], weights: [80], other: 20 };
    });
    assert.equal(observed[0], expected);
    assert.equal(observed.length, 4);
  }
});

test("preserves column alignment after unusable and repeated names, and reserves the last three moves for guesses", async () => {
  const round: Round = { phase: "playing", candidates: [], moves: [{ kind: "ask", text: "Is it red?" }] };
  const result = (await playTwentyQuestions(round, "sometimes", signal, async () => ({
    candidates: [null, "a kite", "the kite", "a sail"],
    weights: [1, 20, 20, 40],
    other: 30,
    questions: [{ text: "Does it fly?", outcomes: "NYYN" }],
  })))!;
  assert.deepEqual(result.round?.candidates, ["a sail", "a kite"]);
  assert.deepEqual(result.round?.forecast?.outcomes, [0.06, 0.94]);
  const late: Round = {
    ...round,
    moves: Array.from({ length: 17 }, () => ({ kind: "ask", text: "Is it outdoors?" })),
  };
  const guess = (await playTwentyQuestions(late, "sometimes", signal, async () => ({
    candidates: ["a glider", "a blimp"],
    weights: [13, 11],
    other: 76,
    questions: [{ text: "Is it rigid?", outcomes: "YN" }],
  })))!;
  assert.equal(guess.view.gameCount, 18);
  assert.equal(guess.view.gamePhase, "guess");
});

test("can spend the last guess on a saved alternative during a planner outage", async () => {
  const round: Round = {
    phase: "playing",
    candidates: ["the violin", "a viola"],
    moves: [
      ...Array.from({ length: 18 }, (): Move => ({ kind: "ask", text: "Does it make music?", answer: "Yes" })),
      { kind: "guess", text: "Is it a violin?" },
    ],
  };
  const result = await playTwentyQuestions(round, "No", signal, shouldNotPlan);
  assert.equal(result?.view.gameCount, 20);
  assert.equal(result?.view.gameText, "Is it a viola?");
});

test("follows a child's ordinary spoken yes and no through broad habitat questions", async () => {
  let result = (await playTwentyQuestions(
    (await start()).round,
    "Ready",
    signal,
    undefined,
    undefined,
    "ready",
  ))!;
  for (const [reply, question] of [
    ["Yes it is", "Is it a real animal?"],
    ["Uh-huh", "Does it spend most of its life in water?"],
    ["No, it doesn't", "Is it usually bigger than a dog?"],
  ]) {
    result = (await playTwentyQuestions(result.round, reply, signal, shouldNotPlan))!;
    assert.equal(result.view.gameText, question);
  }
});

test("named answer predictions survive candidate reordering and uncertain names remain neutral", async () => {
  const round: Round = { phase: "playing", candidates: [], moves: [{ kind: "ask", text: "Is it small?" }] };
  const result = (await playTwentyQuestions(round, "sometimes", signal, async () => ({
    candidates: ["a glider", "a boat", "a kite"],
    weights: [10, 35, 20],
    other: 35,
    questions: [{ text: "Does it float?", yes: ["the boat"], maybe: ["kite"] }],
  })))!;
  assert.deepEqual(result.round?.candidates, ["a boat", "a kite", "a glider"]);
  assert.deepEqual(result.round?.forecast?.outcomes, [0.94, 0.5, 0.06]);
});

test("topic facts are aligned to their questions, and missing topics leave the game open", () => {
  for (const topic of Object.values(topics)) {
    assert.ok(topic.questions.every((q) => q.endsWith("?") && q.length <= 54));
    for (const codes of Object.values(topic.rows)) {
      assert.equal(codes.length, topic.questions.length);
      assert.match(codes, /^[YN?]+$/);
    }
  }
  const birds = topics["Birds, sea life and small creatures"];
  assert.equal(positiveProbability(birds.rows.Robin[birds.questions.indexOf("Does it have feathers?")]), 0.94);
  assert.equal(
    positiveProbability(birds.rows.Octopus[birds.questions.indexOf("Does it have feathers?")]),
    0.06,
  );
  const library = recall(
    [{ kind: "ask", text: "Does it have wheels?", answer: "Yes" }],
    ["Sports and playground equipment"],
    [],
  );
  assert.ok(library.weightFor("a skateboard") > library.weightFor("a soccer ball"));
  assert.equal(library.weightFor("a pink moon buggy"), 1);
  assert.deepEqual(recall([], ["unrecognized topic"], []).questionsFor(["a pink moon buggy"]), []);
});

test("an established topic can choose an informative board question with the network off", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected inference");
  });
  const round: Round = {
    phase: "playing",
    candidates: ["a skateboard", "a soccer ball", "a football", "a baseball bat"],
    topics: ["Sports and playground equipment"],
    moves: Array.from({ length: 8 }, (_, i) => ({
      kind: "ask",
      text: "Earlier turn " + i + "?",
      answer: i < 7 ? "No" : undefined,
    })),
  };
  const next = await playTwentyQuestions(round, "yes", signal);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(next?.view.gamePhase, "playing");
  assert.equal(next?.view.gameCount, 9);
  assert.ok(next?.round?.forecast?.outcomes.some((p) => p !== 0.5));
});

test("a loose topic label cannot force physical toy questions about an item inside a fictional game", () => {
  const outside = recall([], ["Toys and games"], ["a warp crystal", "a mana potion"]);
  assert.deepEqual(outside.leaders, []);
  assert.deepEqual(outside.questionsFor(["a warp crystal", "a mana potion"]), []);
});

test("can recover a missing everyday parent when earlier guesses were all specific varieties", async () => {
  const planner = createTwentyQuestionsPlanner(async (_, data) => {
    if ("topics" in data) return { topics: [], possibilities: ["a clarinet", "a flute"] };
    return {
      candidates: ["a clarinet", "a flute"],
      weights: [21, 21],
      other: 58,
      parent: { name: "a woodwind instrument", children: ["a clarinet", "a flute"] },
      questions: [],
    };
  });
  const round: Round = {
    phase: "playing",
    candidates: [],
    moves: Array.from({ length: 17 }, () => ({ kind: "ask", text: "Can it play music?", answer: "yes" })),
  };
  const guess = await playTwentyQuestions(round, "yes", signal, planner);
  assert.equal(guess?.view.gameText, "Is it a woodwind instrument?");
});

test("prefers an equally informative question that a child can answer from observation", async () => {
  const round: Round = { phase: "playing", candidates: [], moves: [{ kind: "ask", text: "Is it heavy?" }] };
  const result = await playTwentyQuestions(round, "sometimes", signal, async () => ({
    candidates: ["a cow", "a seal", "a goat", "a shark"],
    weights: [12, 12, 12, 12],
    other: 52,
    questions: [
      { text: "Does it chew cud?", yes: ["a cow", "a goat"], maybe: [] },
      { text: "Does it have fins?", yes: ["a seal", "a shark"], maybe: [] },
    ],
  }));
  assert.equal(result?.view.gameText, "Does it have fins?");
});

test("recognizes a distinctive cluster of facts after the shortlist drifts, and respects contrary clues", async () => {
  const clues = [
    "Is it a living thing?",
    "Is it a real animal?",
    "Does it have fur or hair?",
    "Does it have horns?",
    "Does it have hooves?",
    "Does it have spots on its body?",
    "Does it have a long neck?",
  ];
  const moves: Move[] = clues.map((text) => ({ kind: "ask", text, answer: "Yes" }));
  moves.splice(3, 0, { kind: "ask", text: "Is it a kind of cat?", answer: "No" });
  const planner = createTwentyQuestionsPlanner(async () => {
    throw Error("no model needed");
  });
  const round: Round = {
    phase: "playing",
    moves,
    topics: ["Pets and farm animals"],
    candidates: ["a cow", "an ox"],
  };
  assert.equal(
    (await playTwentyQuestions(round, "yes", signal, planner))?.view.gameText.toLowerCase(),
    "is it a giraffe?",
  );
  assert.equal(
    supportedGuess([...moves, { kind: "ask", text: "Does its name start with the letter G?", answer: "No" }]),
    undefined,
  );
  assert.equal(
    supportedGuess([...moves, { kind: "guess", text: "Is it a giraffe?", answer: "No" }]),
    undefined,
  );
  assert.equal(supportedGuess([{ ...moves[0], answer: "No" }, ...moves.slice(1)]), undefined);
});

test("uses the same spoken yes and no in the opening, evidence updates and guess confirmation", () => {
  for (const text of ["Yes", "Yup!", "Mm-hmm.", "It does", "That's right!"])
    assert.equal(yesNoReply(text), true);
  for (const text of ["No", "Nope", "Uh-uh", "It doesn't", "No, it isn't"])
    assert.equal(yesNoReply(text), false);
  for (const text of ["Sometimes", "I do not know", "Yes, but only in the movie"])
    assert.equal(yesNoReply(text), undefined);
});

test("keeps a confirmed person in focus without limiting guesses to a list of famous people", async () => {
  const round: Round = { phase: "playing", moves: [{ kind: "ask", text: "Is it a person?" }], candidates: [] };
  const next = await playTwentyQuestions(round, "Yup", signal, shouldNotPlan);
  assert.equal(next?.view.gameText, "Is it one particular person with a name?");
  const subject = confirmedSubject(next!.round!.moves);
  assert.equal(subject?.description, "a human being");
  assert.ok(subjectWeight("a turtle", subject) < subjectWeight("an astronaut", subject));
  assert.equal(subjectWeight("my cousin Frankie", subject), 1);
});

test("keeps the child's spelling clue when a later shortlist drifts", async () => {
  const round: Round = {
    phase: "playing",
    candidates: [],
    moves: [
      { kind: "ask", text: "Does its name start with the letter P?", answer: "Yes" },
      ...Array.from(
        { length: 16 },
        (): Move => ({ kind: "ask", text: "Is it used at school?", answer: "Sometimes" }),
      ),
    ],
  };
  const result = await playTwentyQuestions(round, "No", signal, async () => ({
    candidates: ["a crayon", "a paper clip"],
    weights: [90, 10],
  }));
  assert.equal(result?.view.gameText, "Is it a paper clip?");
  const recovered = await playTwentyQuestions(
    round,
    "No",
    signal,
    async (_moves, _candidates, _signal, _topics, spelling) => ({
      candidates: spelling ? ["a pencil pouch"] : ["a crayon"],
    }),
  );
  assert.equal(recovered?.view.gameText, "Is it a pencil pouch?");
});

test("separates mathematical ideas from emotions and named fictional people from jobs", async () => {
  const moves = (pairs: [string, string][]): Move[] =>
    pairs.map(([text, answer]) => ({ kind: "ask", text, answer }));
  const ideas = moves([
    ["Is it a feeling or an idea?", "Yes"],
    ["Is it an emotion a person can feel?", "No"],
  ]);
  const next = await playTwentyQuestions(
    { phase: "playing", moves: ideas, candidates: [] },
    "No",
    signal,
    shouldNotPlan,
  );
  assert.equal(next?.view.gameText, "Is it an idea used in math or counting?");
  assert.deepEqual(confirmedSubject(ideas)?.topics, []);
  assert.equal(
    confirmedSubject([
      ...ideas,
      ...moves([
        ["Is it an idea used in math or counting?", "Yes"],
        ["Is it a number?", "Yes"],
      ]),
    ])?.description,
    "a number",
  );
  const actor = moves([
    ["Is it a person?", "Yes"],
    ["Is it one particular person with a name?", "Yes"],
    ["Does this person exist in real life?", "No"],
  ]);
  assert.equal(confirmedSubject(actor)?.description, "one named fictional person");
});
