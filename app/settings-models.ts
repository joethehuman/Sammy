import type { adminModelRoles } from "../lib/household-models";

export type ModelJob = (typeof adminModelRoles)[number] | "image";

export const modelGroups: { id: string; label: string; jobs: ModelJob[] }[] = [
  { id: "conversation", label: "Chat & games", jobs: ["sammy", "title", "game"] },
  { id: "creation", label: "Projects & images", jobs: ["project", "image"] },
  { id: "memory", label: "Memory", jobs: ["memory", "memoryReview"] },
  { id: "review", label: "Safety & review", jobs: ["review", "projectReview", "visualReview"] },
];

export const modelDescriptions: Record<ModelJob, string> = {
  sammy: "Answers questions and chooses tools.",
  title: "Names conversations.",
  game: "Chooses questions and guesses.",
  project: "Runs on a DigitalOcean computer. The router can choose per request.",
  image: "Visual review sees the original and edited images, including anything cropped out.",
  memory: "Finds details worth saving.",
  memoryReview: "Checks proposed memories against the member’s words.",
  review: "Checks replies, transcripts and saved text.",
  projectReview: "Reviews projects without a visual preview.",
  visualReview: "Checks pictures and project previews.",
};
