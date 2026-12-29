// Component diagnostic. The topic is supplied, and the answerer uses the same reference facts.
import { readFile } from "node:fs/promises";
import { information, positiveProbability } from "../../lib/handheld/twenty-questions-evidence.ts";

const topics = JSON.parse(
  await readFile(new URL("../../lib/handheld/twenty-questions-topics.json", import.meta.url)),
);
let seed = 39487;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
}

function identify(codes, answer, confirm) {
  const weights = codes.map(() => 1);
  const asked = new Set();
  for (let turn = 1; turn <= 20; turn++) {
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const posterior = weights.map((weight) => weight / total);
    const leader = posterior.indexOf(Math.max(...posterior));
    let best = -1;
    let gain = 0;
    for (let column = 0; column < codes[0].length; column++) {
      if (asked.has(column)) continue;
      const score = information(
        posterior,
        codes.map((row) => positiveProbability(row[column])),
      );
      if (score > gain) {
        best = column;
        gain = score;
      }
    }
    if (best < 0 || gain < 0.03 || posterior[leader] > 0.66 || turn >= 18) {
      if (confirm(leader)) return turn;
      weights[leader] = 0;
      continue;
    }
    asked.add(best);
    const reply = answer(best);
    if (reply === "?") continue;
    for (const [index, row] of codes.entries()) {
      const probability = positiveProbability(row[best]);
      weights[index] *= reply === "Y" ? probability : 1 - probability;
    }
  }
}

for (const noisy of [false, true]) {
  let wins = 0,
    rounds = 0,
    winningTurns = 0;
  for (const topic of Object.values(topics)) {
    const codes = Object.values(topic.rows);
    for (const [target, facts] of codes.entries()) {
      const turns = identify(
        codes,
        (column) => {
          const truth = facts[column];
          if (noisy && random() < 0.1) return "?";
          if (noisy && truth !== "?" && random() < 0.05) return truth === "Y" ? "N" : "Y";
          return truth;
        },
        (guess) => guess === target,
      );
      rounds++;
      if (turns) {
        wins++;
        winningTurns += turns;
      }
    }
  }
  console.log(JSON.stringify({ noisy, rounds, wins, meanWinningTurns: winningTurns / wins }));
}
