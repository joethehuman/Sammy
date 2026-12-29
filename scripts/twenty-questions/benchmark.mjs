// Optional component comparison for the legacy question planner. Always
// inject a local model. The production game requires a household model role.
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createTwentyQuestionsPlanner } from "../../lib/handheld/twenty-questions-planner.ts";
import { playTwentyQuestions, startTwentyQuestions } from "../../lib/handheld/twenty-questions.ts";

const [mode = "--plan", suite, parallel = "1"] = process.argv.slice(2);
if (!["--plan", "--local"].includes(mode) || process.argv.length > 5)
  throw Error("Choose --plan or --local, optionally followed by suite and worker count");
const allCards = JSON.parse(await readFile(new URL("./cards.json", import.meta.url), "utf8"));
const cards = allCards.filter((card) => !suite || suite === "all" || card.suite === suite);
if (!cards.length) throw Error("No cards selected");
const workers = Number(parallel);
if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw Error("Choose 1–8 workers");
if (mode === "--plan") {
  console.log(
    JSON.stringify({
      rounds: cards.length,
      suites: [...new Set(cards.map((c) => c.suite))],
      workers,
      planner: "legacy",
      model: "explicit local server only",
    }),
  );
  process.exit(0);
}
if (process.env.CI || !process.env.TWENTY_QUESTIONS_LOCAL_URL)
  throw Error("Set TWENTY_QUESTIONS_LOCAL_URL for a local OpenAI-compatible model outside CI");
const endpoint = new URL(process.env.TWENTY_QUESTIONS_LOCAL_URL);
if (
  endpoint.protocol !== "http:" ||
  !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
  endpoint.username ||
  endpoint.password ||
  endpoint.search ||
  endpoint.hash
)
  throw Error("Use a local loopback HTTP endpoint without credentials");
const localTimeout = 360_000;
const model = process.env.TWENTY_QUESTIONS_LOCAL_MODEL || "local";
const headers = { "Content-Type": "application/json" };
const localPlanner = createTwentyQuestionsPlanner(async (instruction, data, tokens, signal) => {
  const result = await fetch(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(localTimeout)]),
    body: JSON.stringify({
      model,
      max_tokens: tokens,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: instruction },
        { role: "user", content: JSON.stringify(data) },
      ],
    }),
  });
  if (!result.ok) throw Error("Local model returned " + result.status);
  return JSON.parse((await result.json()).choices[0].message.content);
});
const replies = ["Yes", "No", "Sometimes", "I do not know"];
const answerFormat = {
  type: "json_schema",
  json_schema: {
    name: "answer",
    schema: {
      type: "object",
      properties: { answer: { type: "string", enum: replies } },
      required: ["answer"],
      additionalProperties: false,
    },
  },
};
const normalize = (s) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:a|an|the) /, "");
async function answer(card, view) {
  if (view.gamePhase === "guess") {
    const guess = normalize(view.gameText.replace(/^is it /i, ""));
    return [card.secret, ...card.aliases].some((s) => normalize(s) === guess) ? "Yes" : "No";
  }
  const word = normalize(card.secret);
  const letter = /^Does its name start with the letter ([A-Z])\?$/.exec(view.gameText);
  if (letter) return word.startsWith(letter[1].toLowerCase()) ? "Yes" : "No";
  if (view.gameText === "Is its name two or more words, like ice cream?")
    return word.includes(" ") ? "Yes" : "No";
  if (card.verifiedAnswers?.[view.gameText]) return card.verifiedAnswers[view.gameText];
  for (let attempt = 0; attempt < 5; attempt++) {
    let response;
    const replyAsJson = attempt % 2 === 1;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(localTimeout),
        body: JSON.stringify({
          model: process.env.TWENTY_QUESTIONS_ORACLE_MODEL || model,
          temperature: 0,
          max_tokens: 96,
          chat_template_kwargs: { enable_thinking: false },
          ...(replyAsJson
            ? { response_format: answerFormat }
            : { grammar: 'root ::= "Yes" | "No" | "Sometimes" | "I do not know"' }),
          messages: [
            {
              role: "system",
              content: replyAsJson
                ? "You answer one question about a secret from a fact card. Always output a JSON object with the single field answer set to Yes, No, Sometimes, or I do not know. Use the usual meaning. Choose Sometimes for a genuinely variable trait."
                : "Answer one question about the specified secret as a knowledgeable child. Use its usual meaning and the supplied facts. Answer only Yes, No, Sometimes, or I do not know. Prefer yes or no for typical properties. Say sometimes for genuinely variable answers.",
            },
            {
              role: "user",
              content: JSON.stringify({ secret: card.secret, facts: card.facts, question: view.gameText }),
            },
          ],
        }),
      });
    } catch (error) {
      if (attempt === 4) throw error;
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (response.ok) {
      const content = (await response.json()).choices[0].message.content;
      let text = typeof content === "string" ? content.trim() : "";
      if (replyAsJson) {
        try {
          text = JSON.parse(text).answer;
        } catch {
          text = "";
        }
      }
      text = typeof text === "string" ? text.replace(/[.!]$/, "") : "";
      if (/^(yes|no|sometimes|i do not know)$/i.test(text)) return text;
    } else {
      await response.body?.cancel();
    }
    await sleep(2000 * (attempt + 1));
  }
  throw Error("Oracle unavailable");
}
async function run(card) {
  const signal = new AbortController().signal;
  let game = startTwentyQuestions("legacy");
  game = await playTwentyQuestions(game.round, "Ready", signal, localPlanner);
  while (game.view.gamePhase === "playing" || game.view.gamePhase === "guess") {
    const { gameText, gamePhase, gameCount } = game.view;
    const reply = await answer(card, game.view);
    let advanced = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const before = performance.now();
      const next = await playTwentyQuestions(game.round, reply, signal, localPlanner);
      advanced = next.view.gameCount !== gameCount || next.view.gamePhase !== gamePhase;
      console.log(
        JSON.stringify({
          secret: card.secret,
          gameCount,
          gamePhase,
          gameText,
          reply,
          advanced,
          ms: Math.round(performance.now() - before),
        }),
      );
      if (advanced) {
        game = next;
        break;
      }
      await sleep(2500 * (attempt + 1));
    }
    if (!advanced) throw Error("Planner unavailable");
  }
  const result = { secret: card.secret, result: game.view.gamePhase, count: game.view.gameCount };
  console.log(JSON.stringify(result));
  return result;
}
const outcomes = [];
let index = 0;
await Promise.all(
  Array.from({ length: workers }, async () => {
    while (index < cards.length) {
      const card = cards[index++];
      try {
        outcomes.push({ ...(await run(card)), suite: card.suite });
      } catch (error) {
        const result = { secret: card.secret, result: "error", reason: error.message };
        console.log(JSON.stringify(result));
        outcomes.push({ ...result, suite: card.suite });
        process.exitCode = 1;
      }
    }
  }),
);

const summary = [...new Set(outcomes.map((o) => o.suite))].map((suite) => {
  const runs = outcomes.filter((o) => o.suite === suite);
  const wins = runs.filter((o) => o.result === "won");
  return {
    suite,
    rounds: runs.length,
    wins: wins.length,
    stumped: runs.filter((o) => o.result === "reveal").length,
    errors: runs.filter((o) => o.result === "error").length,
  };
});
console.log(JSON.stringify({ summary }));
