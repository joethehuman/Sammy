import knowledge from "./twenty-questions-topics.json";
import type { Move } from "./twenty-questions";

type Topic = { questions: string[]; rows: Record<string, string> };
const topics: Record<string, Topic> = knowledge;
export const topicNames = Object.keys(topics);
const animalTopics = new Set([
  "Wild land animals",
  "Pets and farm animals",
  "Birds, sea life and small creatures",
]);
const subjects = [
  {
    question: "Is it a person?",
    description: "a human being",
    topics: ["Jobs and real people", "Fictional characters"],
  },
  { question: "Is it a real animal?", description: "a real animal", topics: [...animalTopics] },
  {
    question: "Is it a plant?",
    description: "a plant",
    topics: ["Plants and growing things", "Fruit, vegetables and ingredients"],
  },
  {
    question: "Is it an emotion a person can feel?",
    description: "an emotion",
    topics: ["Feelings, qualities and ideas"],
  },
  {
    question: "Is it a character?",
    description: "a fictional character",
    topics: ["Fictional characters", "Imaginary creatures and objects"],
  },
];
const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export const nameKey = (s: string) =>
  normalize(s)
    .replace(/^is it /, "")
    .replace(/^(?:an? |the )/, "");

// Spoken replies from children vary even when the underlying answer is clear.
export function yesNoReply(text: string): boolean | undefined {
  const reply = normalize(text);
  if (
    /^(?:yes|yeah|yep|yup|uh huh|mm hmm|correct|right|exactly|it (?:is|does|can|has)|you (?:got|guessed) it|thats (?:it|right|correct)|you win)(?: (?:it (?:is|does|can|has)|thats (?:it|right)|you (?:got|guessed) it|exactly|sammy))*$/.test(
      reply,
    )
  )
    return true;
  if (
    /^(?:no|nope|nah|uh uh)(?: it (?:isnt|is not|doesnt|does not|cant|cannot|hasnt|has not))?$/.test(reply) ||
    /^it (?:isnt|is not|doesnt|does not|cant|cannot|hasnt|has not)$/.test(reply)
  )
    return false;
}

const stopWords = new Set([
  "is",
  "it",
  "a",
  "an",
  "the",
  "does",
  "can",
  "do",
  "to",
  "of",
  "its",
  "usually",
  "mainly",
  "mostly",
]);
export function questionKey(text: string) {
  const normalized = normalize(text);
  if (/^(does it (?:live|spend most of its life)|is it usually found) in (?:the )?water$/.test(normalized))
    return "aquatic habitat";
  const habitat = /^(?:does it (?:usually )?live|is it usually found) in (.+)$/.exec(normalized);
  if (habitat) return "habitat " + habitat[1];
  const trait = normalized.replace(/ (?:on its body|on its skin)$/, "");
  return trait
    .split(" ")
    .filter((word) => !stopWords.has(word))
    .join(" ");
}

const entropy = (p: number) => (p <= 0 || p >= 1 ? 0 : -p * Math.log2(p) - (1 - p) * Math.log2(1 - p));
export function information(weights: number[], probabilities: number[], other = 0) {
  let yes = other * 0.5;
  let uncertainty = other;
  for (let i = 0; i < weights.length; i++) {
    yes += weights[i] * probabilities[i];
    uncertainty += weights[i] * entropy(probabilities[i]);
  }
  return entropy(yes) - uncertainty;
}

export const positiveProbability = (code: unknown) => {
  if (/^(y|yes)$/i.test(String(code))) return 0.94;
  if (/^(n|no)$/i.test(String(code))) return 0.06;
  return 0.5;
};

// Correct medical or taxonomic facts can still make poor questions for a child.
export function answerReliability(text: string) {
  return /\b(cud|taxonomic|genus|species|vertebrate|invertebrate|ceramic|century|chemical|spiral.shaped|world.s fair|endemic|exoskeleton)\b/i.test(
    text,
  )
    ? 0.45
    : 1;
}

function observedTraits(moves: Move[]) {
  const answers = new Map<string, boolean>();
  for (const move of moves) {
    if (move.kind !== "ask") continue;
    const reply = yesNoReply(move.answer || "");
    if (reply !== undefined) answers.set(questionKey(move.text), reply);
  }
  return answers;
}

const nameTopics = new Map<string, Set<string>>();
for (const [label, topic] of Object.entries(topics)) {
  for (const name of Object.keys(topic.rows)) {
    const key = nameKey(name);
    const labels = nameTopics.get(key) ?? new Set<string>();
    labels.add(label);
    nameTopics.set(key, labels);
  }
}

export function confirmedSubject(moves: Move[]) {
  const answers = observedTraits(moves);
  const answer = (text: string) => answers.get(questionKey(text));
  if (answer("Is it a person?") && answer("Is it one particular person with a name?")) {
    const real = answer("Does this person exist in real life?");
    if (real === false)
      return {
        description: "one named fictional person",
        topics: ["Fictional characters", "Imaginary creatures and objects"],
      };
    if (real === true) return { description: "one named real person, not an occupation", topics: [] };
  }
  if (answer("Is it a feeling or an idea?") && answer("Is it an emotion a person can feel?") === false) {
    const math = answer("Is it an idea used in math or counting?");
    const description = answer("Is it a number?")
      ? "a number"
      : math
        ? "a mathematical idea"
        : "an idea other than an emotion";
    return { description, topics: [] };
  }
  if (answer("Does it breathe through a blowhole on its head?") && answer("Is it a real animal?")) {
    return {
      description: "an aquatic mammal with a blowhole, such as a kind of whale, dolphin, or porpoise",
      topics: ["Birds, sea life and small creatures"],
    };
  }
  return subjects.find((subject) => answers.get(questionKey(subject.question)) === true);
}

// An unknown name can always enter, including one shared by a real person and an object.
export function subjectWeight(name: string, subject: ReturnType<typeof confirmedSubject>) {
  const labels = nameTopics.get(nameKey(name));
  if (!subject || !subject.topics.length || !labels || subject.topics.some((label) => labels.has(label)))
    return 1;
  return 0.1;
}

export function spellingClues(moves: Move[]) {
  return moves.flatMap((move) => {
    if (move.kind !== "ask") return [];
    const reply = yesNoReply(move.answer ?? "");
    if (reply === undefined) return [];
    const letter = /^Does its name start with the letter ([A-Z])\?$/.exec(move.text)?.[1];
    if (letter) return [{ property: letter.toLowerCase(), reply }];
    if (move.text === "Is its name two or more words, like ice cream?")
      return [{ property: "multiple words", reply }];
    return [];
  });
}

export function fitsSpelling(name: string, clues: ReturnType<typeof spellingClues>) {
  const key = nameKey(name);
  return clues.every(
    ({ property, reply }) =>
      (property === "multiple words" ? key.includes(" ") : key.startsWith(property)) === reply,
  );
}

function observationsFor(topic: Topic, answers: Map<string, boolean>) {
  return topic.questions.flatMap((text, index) => {
    const answer = answers.get(questionKey(text));
    return answer === undefined ? [] : [{ index, answer, reliability: answerReliability(text) }];
  });
}

function fitTraits(codes: string, observations: ReturnType<typeof observationsFor>) {
  let evidence = 0,
    conflicts = 0,
    likelihood = 1;
  for (const { index, answer, reliability } of observations) {
    const prediction = positiveProbability(codes[index]);
    if (prediction === 0.5) continue;
    const match = answer ? prediction : 1 - prediction;
    likelihood *= 1 + 1.4 * reliability * (match - 0.5);
    evidence++;
    if (match < 0.5) conflicts++;
  }
  return { evidence, conflicts, likelihood };
}

// A distinctive combination of independently asked traits may identify a
// familiar answer even after the model has drifted into another category.
export function supportedGuess(moves: Move[]) {
  if (moves.length < 6 || moves.at(-1)?.kind === "guess") return;
  if (moves.some((m) => (m.answer?.split(/\s+/).length ?? 0) >= 5)) return;
  const answers = observedTraits(moves);
  const excluded = new Set(moves.filter((m) => m.kind === "guess").map((m) => nameKey(m.text)));
  const matches: { name: string; topic: string; share: number }[] = [];
  const subject = confirmedSubject(moves);
  const animal = answers.get(questionKey("Is it a real animal?"));
  const living = answers.get(questionKey("Is it a living thing?"));
  for (const [label, topic] of Object.entries(topics)) {
    if (subject && !subject.topics.includes(label)) continue;
    if ((animal === false || living === false) && animalTopics.has(label)) continue;
    if (living === false && label === "Plants and growing things") continue;
    const observations = observationsFor(topic, answers);
    if (observations.length < 3) continue;
    const rows = Object.entries(topic.rows)
      .map(([name, codes], index) => {
        const fit = fitTraits(codes, observations);
        return { name, ...fit, weight: fit.likelihood / (1 + index / 12) };
      })
      .sort((a, b) => b.weight - a.weight);
    const [first, second] = rows;
    if (!second || first.evidence < 3 || first.conflicts || excluded.has(nameKey(first.name))) continue;
    const share = first.weight / rows.reduce((total, r) => total + r.weight, 0);
    if (share >= 0.64 && first.weight >= 4 * second.weight)
      matches.push({ name: first.name, topic: label, share });
  }
  matches.sort((a, b) => b.share - a.share);
  const winner = matches[0];
  if (!winner || matches.some((m) => nameKey(m.name) !== nameKey(winner.name))) return;
  if (!fitsSpelling(winner.name, spellingClues(moves))) return;
  if (!animalTopics.has(winner.topic)) return winner;
  const name = winner.name.includes(" ") ? winner.name : winner.name.toLowerCase();
  return { ...winner, name: (/^[aeiou]/i.test(name) ? "an " : "a ") + name };
}

type FeatureQuestion = { text: string; yes: string[]; maybe: string[]; poolGain: number };
export function recall(moves: Move[], labels: string[], suggestions: string[]) {
  const asked = new Map(moves.map((m) => [questionKey(m.text), normalize(m.answer || "")]));
  const excluded = new Set(moves.filter((m) => m.kind === "guess").map((m) => nameKey(m.text)));
  const proposed = new Set(suggestions.map(nameKey));
  const answers = observedTraits(moves);
  const reminders: Record<string, string[]> = {};
  const leaders: { name: string; share: number; evidence: number }[] = [];
  const fit = new Map<string, { evidence: number; factor: number }>();
  const features: { topic: Topic; index: number; text: string; gain: number }[] = [];
  for (const [rank, label] of labels.entries()) {
    if (!Object.hasOwn(topics, label)) continue;
    const topic = topics[label];
    const observations = observationsFor(topic, answers);
    const pool = Object.entries(topic.rows)
      .filter(([name]) => !excluded.has(nameKey(name)))
      .map(([name, codes], index) => {
        const { evidence, likelihood } = fitTraits(codes, observations);
        const key = nameKey(name);
        if (evidence > (fit.get(key)?.evidence ?? 0)) {
          fit.set(key, { evidence, factor: Math.min(1.65, Math.max(0.3, Math.sqrt(likelihood))) });
        }
        const prior = 1 / (1 + index / 8);
        return { name, codes, evidence, weight: prior * likelihood * (proposed.has(key) ? 2 : 1) };
      })
      .sort((a, b) => b.weight - a.weight);
    reminders[label] = pool.slice(0, 32).map((row) => row.name);
    const coverage = pool.filter((row) => proposed.has(nameKey(row.name))).length;
    // A topic label alone cannot make questions about its examples applicable.
    // For example, an object inside a game has different properties from the game.
    if (pool.length < 4 || !coverage) continue;
    const sum = pool.reduce((s, row) => s + row.weight, 0);
    const weights = pool.map((row) => row.weight / sum);
    for (const row of pool.slice(0, 12)) {
      leaders.push({ name: row.name, share: row.weight / sum / (1 + rank), evidence: row.evidence });
    }
    const relevance = (0.6 + 0.4 * Math.min(1, coverage / 4)) / (1 + 0.25 * rank);
    for (const [index, text] of topic.questions.entries()) {
      if (asked.has(questionKey(text))) continue;
      const gain =
        relevance *
        answerReliability(text) *
        information(
          weights,
          pool.map((row) => positiveProbability(row.codes[index])),
        );
      if (gain > 0.2) features.push({ topic, index, text, gain });
    }
  }
  features.sort((a, b) => b.gain - a.gain);
  const best = features
    .filter((f, i) => features.findIndex((item) => questionKey(item.text) === questionKey(f.text)) === i)
    .slice(0, 4);
  leaders.sort((a, b) => b.share - a.share);
  return {
    reminders,
    leaders,
    weightFor(name: string) {
      return fit.get(nameKey(name))?.factor ?? 1;
    },
    questionsFor(names: string[]) {
      return best.map(({ topic, index, text, gain }): FeatureQuestion => {
        const rows = new Map(Object.entries(topic.rows).map(([name, codes]) => [nameKey(name), codes]));
        const yes: string[] = [],
          maybe: string[] = [];
        for (const name of names) {
          const code = rows.get(nameKey(name))?.[index];
          if (code === "Y") yes.push(name);
          else if (code !== "N") maybe.push(name);
        }
        return { text, yes, maybe, poolGain: gain };
      });
    },
  };
}
