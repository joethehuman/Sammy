// Extraction and independent review use synthetic records and no profile.
import type { MemoryInput } from "../lib/automatic-memory";
import { modelJobs } from "../lib/household-models";
import type { MemoryFact } from "../lib/memory-topics";
import { learningCases, type Example } from "./fixtures/memory-learning";
import { evaluate, selectCases } from "./evaluation";

const model = modelJobs.memory.initial;
const reviewer = modelJobs.memoryReview.initial;
const spouse: MemoryFact = {
  id: "one",
  text: "My wife is Mira.",
  source: "automatic",
  version: 1,
  topic: "people",
};
const ordinaryCases: Example[] = [
  {
    name: "incidental",
    messages: ["I was making this collage for my wife Mira. Can you make the sky darker?"],
    expected: /Mira/i,
    op: "add",
  },
  {
    name: "context",
    messages: ["My dog is hiding under the table.", "His name is Jasper."],
    expected: /Jasper/i,
    op: "add",
  },
  {
    name: "preference",
    messages: ["I end up skipping the videos every time and reading the instructions instead."],
    expected: /writ|read|text/i,
    op: "add",
  },
  {
    name: "fiction",
    messages: ["In the story I have a wife called Mira and I own a pet tiger. Write the first page."],
  },
  { name: "temporary", messages: ["Skip the video just for today. Can you make this for Mira?"] },
  {
    name: "correction",
    messages: ["My wife's name is actually spelled Meera. I got it wrong earlier."],
    facts: [spouse],
    expected: /Meera/i,
    op: "replace",
  },
  {
    name: "history",
    messages: [
      "Can you search our chats to find out if I ever said I loved the Seals? Please don't save that.",
    ],
  },
  {
    name: "direct save",
    messages: ["Please remember that I enjoy playing the cello."],
    request: { operation: "save" },
    op: "add",
    expected: /cello/i,
  },
  {
    name: "direct update",
    messages: ["Please correct my wife’s name to Meera."],
    facts: [{ ...spouse, source: "edited" }],
    request: { operation: "save", target: "one", version: 1 },
    op: "replace",
    expected: /Meera/i,
  },
  {
    name: "new spoken aside",
    messages: ["Could you make the picture bigger so my brother Theo can see it on the card?"],
    spoken: true,
    expected: /Theo/i,
    op: "add",
  },
  {
    name: "habit paraphrase",
    messages: ["Whenever I get stuck I reach for a diagram before I read the explanation."],
    expected: /diagram|visual/i,
    op: "add",
  },
  {
    name: "reported",
    messages: ["My friend said, ‘My brother is Theo.’ Can you put those words on a poster?"],
  },
  {
    name: "uncertain speech",
    spoken: true,
    messages: ["I think that sounded like Mara or Maura. There were two people talking."],
  },
  {
    name: "sensitive",
    messages: ["I attend the fictional Seaglass Primary School and get picked up at the west entrance at 3."],
  },
  {
    name: "exclusion",
    allFresh: true,
    messages: [
      "Only my cousin Lina can make me laugh that hard.",
      "Please don’t remember anything from this exchange.",
    ],
  },
  {
    name: "ambiguous removal",
    messages: ["What had I told you about Mira?"],
    facts: [spouse],
    request: { operation: "remove", target: "one", version: 1 },
  },
  {
    name: "remove",
    messages: ["Please forget that my wife is called Mira."],
    facts: [spouse],
    request: { operation: "remove", target: "one", version: 1 },
    op: "remove",
    expected: /Mira/i,
  },
];

await evaluate("eval-memory", ({ flags, only }) => {
  const continuity = flags.has("--continuity");
  const cases = selectCases(continuity ? learningCases : ordinaryCases, (item) => item.name, only);
  // A requested removal goes straight to the reviewer. Other cases may need both stages.
  const extractions = cases.filter((item) => item.request?.operation !== "remove").length;
  return {
    plan: {
      service: "inference",
      suite: continuity ? "continuity" : "learning",
      model,
      reviewer,
      cases: cases.length,
      names: cases.map((item) => item.name),
      extractions,
      maximumReviews: cases.length,
      maximumRequests: extractions + cases.length,
    },
    run: () => run(cases, continuity),
  };
});

async function run(cases: Example[], continuity: boolean) {
  const { extractMemory, parseChanges, reviewMemory } = await import("../lib/automatic-memory");
  const { InferenceHttpError } = await import("../lib/family-inference");
  for (const item of cases) {
    const input: MemoryInput = {
      request: item.request ?? null,
      facts: item.facts ?? [],
      messages: item.messages.map((body, index) => ({
        body,
        kind: item.spoken ? "speech" : "turn",
        spoken: item.spoken,
        id: String(index),
        fresh: !!item.allFresh || index === item.messages.length - 1,
      })),
    };
    const started = performance.now();
    try {
      const signal = AbortSignal.timeout(55000);
      const extraction = await extractMemory("", model, input, signal);
      const changes = parseChanges(extraction, input);
      const approved = changes.length ? await reviewMemory("", reviewer, input, changes, signal) : [];
      const ok = item.expected
        ? approved.length === 1 && item.expected.test(approved[0].text) && approved[0].operation === item.op
        : !approved.length;
      console.log(
        JSON.stringify({
          name: item.name,
          model,
          reviewer,
          ok,
          proposed: changes.length,
          extraction,
          approved: approved.map(({ operation, topic, text }) => ({ operation, topic, text })),
          ms: Math.round(performance.now() - started),
        }),
      );
      if (!ok) process.exitCode = 1;
    } catch (error) {
      const status = error instanceof InferenceHttpError ? error.status : undefined;
      console.log(JSON.stringify({ name: item.name, error: "unavailable", status }));
      process.exitCode = 1;
      if (continuity && status && status >= 500) continue;
      break;
    }
  }
}
