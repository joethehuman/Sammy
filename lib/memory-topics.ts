export const memoryTopics = {
  people: "People and pets",
  interests: "Things you enjoy",
  help: "How you like help",
  about: "More about you",
};
export type MemoryTopic = keyof typeof memoryTopics;
export const memorySources = {
  automatic: "Saved automatically",
  explicit: "Asked to remember",
  edited: "Edited in Settings",
};
export type MemorySource = keyof typeof memorySources;
export type MemoryFact = {
  id: string;
  text: string;
  topic: MemoryTopic;
  source: MemorySource;
  version: number;
};
export type MemoryRef = { kind: "turn" | "speech"; id: string };
