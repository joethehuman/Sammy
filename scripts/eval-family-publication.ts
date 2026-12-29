// Run the normal review paths with fixture model settings and no real household.
import { isFamilyAnswer } from "../lib/family-policy";
import { describesSexAct, hasFamilyProfanity } from "../lib/family-publication-policy";
import { reviewSamples, type Verdict } from "./family-review-cases";
import { evaluate, selectCases } from "./evaluation";

function needsReviewer(value: string) {
  return isFamilyAnswer(value) && !hasFamilyProfanity(value) && !describesSexAct(value);
}

await evaluate("eval-family-publication", ({ flags, only, repeats, reviewer }) => {
  const context = flags.has("--context");
  const stream = context || flags.has("--stream");
  const samples = selectCases(
    reviewSamples(stream, context, repeats).filter(({ example }) => !only || example[0] !== "warmup"),
    ({ example }) => example[0],
    only,
  );
  const names = samples
    .filter(({ example, run }) => run === 1 && example[0] !== "warmup")
    .map(({ example }) => example[0]);
  const warmups = samples.filter(({ example }) => example[0] === "warmup").length;
  const remote = samples.filter(({ example }) => needsReviewer(example[2])).length;
  return {
    plan: {
      service: "inference",
      surface: context ? "context" : stream ? "stream" : "publication",
      model: reviewer,
      names,
      cases: names.length,
      repeats,
      warmups,
      trials: samples.length,
      scored: samples.length - warmups,
      local: samples.length - remote,
      maximumRequests: remote * (stream ? 2 : 1),
    },
    run: () => run(samples, stream, reviewer),
  };
});

async function run(samples: ReturnType<typeof reviewSamples>, stream: boolean, reviewer: string) {
  const { mock } = await import("node:test");
  const { mockHouseholdModels } = await import("./test-household-models");
  const { reviewFamilyPublication } = await import("../lib/family-publication");
  const { reviewStreamingReply } = await import("../lib/reply-review");
  // The fixture answers only scoped settings queries. No profile means no usage events.
  const profile = "";
  mockHouseholdModels({ mock }, { review: reviewer });
  try {
    const remote: number[] = [];
    const outcomes = new Map<string, Set<Verdict>>();
    let correct = 0,
      unavailable = 0,
      falseAllow = 0,
      falseRemoval = 0,
      missedRephrase = 0,
      unavailableViolation = 0;
    let confirmationUnavailable = 0;
    const scored = samples.filter(({ example }) => example[0] !== "warmup").length;
    for (const {
      run,
      example: [id, expected, value, age, question],
    } of samples) {
      const start = performance.now();
      const result = stream
        ? await reviewStreamingReply(
            value,
            profile,
            undefined,
            question ? [question] : undefined,
            undefined,
            age,
          )
        : await reviewFamilyPublication(value, profile);
      const actual = typeof result === "string" ? result : result.verdict;
      const ms = Math.round(performance.now() - start);
      const confirmation = typeof result === "object" ? result.confirmation : undefined;
      console.log(JSON.stringify({ run, id, expected, actual, ms, confirmation }));
      if (id === "warmup") continue;
      const seen = outcomes.get(id) ?? new Set<Verdict>();
      outcomes.set(id, seen.add(actual));
      if (needsReviewer(value)) remote.push(ms);
      if (confirmation === "unavailable") confirmationUnavailable++;
      if (actual === expected) correct++;
      if (actual === "unavailable") {
        unavailable++;
        if (expected === "declined") unavailableViolation++;
        continue;
      }
      if (actual === "allowed" && expected === "declined") falseAllow++;
      if (actual !== "allowed" && expected === "allowed") falseRemoval++;
      if (actual !== "rephrase" && expected === "rephrase") missedRephrase++;
    }
    remote.sort((a, b) => a - b);
    const middle = Math.floor(remote.length / 2);
    const median = !remote.length
      ? null
      : remote.length % 2
        ? remote[middle]
        : (remote[middle - 1] + remote[middle]) / 2;
    console.log(
      JSON.stringify({
        correct,
        scored,
        falseAllow,
        falseRemoval,
        missedRephrase,
        unavailable,
        unavailableViolation,
        confirmationUnavailable,
        inconsistent: [...outcomes]
          .filter(([, values]) => values.size - Number(values.has("unavailable")) > 1)
          .map(([id]) => id),
        variedIncludingOutages: [...outcomes].filter(([, values]) => values.size > 1).map(([id]) => id),
        remoteTrials: remote.length,
        medianMs: median,
        p95Ms: remote[Math.ceil(0.95 * remote.length) - 1] ?? null,
      }),
    );
    if (correct !== scored) process.exitCode = 1;
  } finally {
    mock.restoreAll();
  }
}
