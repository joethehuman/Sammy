import type { adminModelRoles } from "../lib/household-models";

export type ModelJob = (typeof adminModelRoles)[number] | "image";

export const modelGroups: { id: string; label: string; jobs: ModelJob[] }[] = [
  { id: "conversation", label: "Chat & games", jobs: ["sammy", "title", "game"] },
  { id: "creation", label: "Projects & images", jobs: ["project", "image"] },
  { id: "memory", label: "Memory", jobs: ["memory", "memoryReview"] },
  { id: "review", label: "Safety & review", jobs: ["review", "projectReview", "visualReview"] },
];

export const modelDescriptions: Record<ModelJob, string> = {
  sammy: "Answers questions, chooses tools and decides when to start a project.",
  title: "Suggests short titles so you can find past conversations.",
  game: "Chooses the next question or guess in Twenty Questions.",
  project: "Researches a topic or builds a file. The project router can pick a model for each request.",
  image:
    "Creates pictures in chat and projects, and handles creative photo edits. Simple edits run on your server. Visual review receives previews of the original and the edit, including areas you crop out.",
  memory: "Finds details to save when asked and, if enabled, after a conversation.",
  memoryReview: "Checks each proposed memory against the member’s words and family rules before saving.",
  review: "Checks replies, transcripts and saved text against your family’s rules.",
  projectReview: "Checks a project against the request and its sources when there’s no visual preview.",
  visualReview: "Checks pictures and reviews the result and layout of projects with a visual preview.",
};
