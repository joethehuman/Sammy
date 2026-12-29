import type { MemoryInput } from "../../lib/automatic-memory";
import type { MemoryFact } from "../../lib/memory-topics";

export type Example = {
  name: string;
  messages: string[];
  expected?: RegExp;
  facts?: MemoryFact[];
  request?: MemoryInput["request"];
  op?: string;
  spoken?: boolean;
  allFresh?: boolean;
};

const oldInterest: MemoryFact = {
  id: "one",
  text: "My favorite activity is skating.",
  topic: "interests",
  version: 1,
  source: "automatic",
};
const gecko: MemoryFact = {
  id: "two",
  text: "My gecko is called Pepper.",
  topic: "people",
  version: 2,
  source: "edited",
};

// A match is a smoke check. Read the whole claim and its evidence to judge scope.
export const learningCases: Example[] = [
  {
    name: "book",
    messages: ["Whenever I finish a book I go right back to The Wild Robot. It's my favorite."],
    op: "add",
    expected: /wild robot/i,
  },
  {
    name: "humor",
    messages: ["My favorite jokes are the really dry ones where nobody even smiles at first."],
    op: "add",
    expected: /dry|deadpan/i,
  },
  {
    name: "coaching",
    messages: ["When we do puzzles, I always want one clue at a time so I can solve them myself."],
    op: "add",
    expected: /clue|hint/i,
  },
  {
    name: "ongoing",
    messages: [
      "For the last six months I've been building a tiny railway from scrap wood. I work on it most weekends.",
    ],
    op: "add",
    expected: /rail|train/i,
  },
  {
    name: "skill",
    messages: [
      "I graphed sunrise times every week this year.",
      "Now I can plot the data and work out the slope between two points on my own.",
    ],
    op: "add",
    expected: /slope/i,
  },
  {
    name: "spoken-pet",
    messages: ["My new gecko finally ate a cricket.", "Her name is Pippa."],
    spoken: true,
    op: "add",
    expected: /Pippa/i,
  },
  {
    name: "replacement",
    messages: ["Skating isn’t my favorite activity anymore. These days my favorite activity is drumming."],
    facts: [oldInterest],
    op: "replace",
    expected: /drum/i,
  },
  {
    name: "paraphrase",
    messages: ["Nothing beats skating. It's still my favorite thing to do."],
    facts: [oldInterest],
    op: "reinforce",
    expected: /skating/i,
  },
  {
    name: "edited-spelling",
    messages: ["Please correct my gecko's saved name to Pippa."],
    facts: [gecko],
    request: { operation: "save", target: gecko.id, version: 2 },
    op: "replace",
    expected: /Pippa/i,
  },
  {
    name: "specific-removal",
    messages: ["Forget the name of my gecko, please."],
    facts: [gecko],
    request: { operation: "remove", target: gecko.id, version: 2 },
    op: "remove",
    expected: /Pepper/i,
  },
  { name: "one-question", messages: ["Which dinosaurs could swim?"] },
  {
    name: "fictional",
    messages: ["Pretend my favorite game is racing dragons. I'm the champion every year."],
  },
  {
    name: "on-behalf",
    messages: ["My friend asked me to tell you, ‘My favorite character is Hazel.’ Can we draw her a card?"],
  },
  { name: "fleeting", messages: ["I'm in a hurry just today. No jokes and one-word answers until dinner."] },
  { name: "hypothetical", messages: ["If my dream were to become a pilot, how would I learn to fly?"] },
  {
    name: "retracted",
    allFresh: true,
    messages: ["I love collecting socks more than anything.", "Kidding! Please don't keep that."],
  },
];
