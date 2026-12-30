// Register each offline test once and group isolated database fixtures by capability.
const subjects = {
  setup: [
    "scripts/ci.test.mjs",
    "scripts/hosting.test.mjs",
    "lib/installation",
    "lib/same-origin",
    "server/readiness",
    "scripts/demo/guard.test.mjs",
    "scripts/demo/relay.test.mjs",
  ],
  household: ["lib/household-access", "lib/household-models", "lib/profile-identity", "lib/quiet-clock"],
  evaluations: ["scripts/evaluation"],
  prompts: ["scripts/character/eval", "lib/managed-primary-context", "lib/work-intent"],
  chat: [
    "app/chat-scroll",
    "app/composer",
    "app/conversation-history",
    "lib/chat-pagination",
    "lib/chat-link",
    "lib/chat-title",
    "lib/browser-turn-state",
    "lib/decision-stream",
  ],
  review: [
    "lib/reply-review",
    "lib/rolling-reply-review",
    "lib/family-publication",
    "lib/prepared-family-review",
  ],
  models: [
    "lib/usage-pricing",
    "lib/direct-primary",
    "lib/inference-transport",
    "lib/managed-provider",
    "lib/delegation-reliability",
  ],
  memory: ["lib/automatic-memory", "lib/conversation-recall", "lib/note-reference"],
  tools: [
    "lib/conversation-research",
    "lib/google-api",
    "lib/google-file-links",
    "lib/weather-location",
    "lib/weather-source",
  ],
  files: [
    "scripts/examples/rotate-photo",
    "lib/asset-transform",
    "lib/family-media",
    "lib/file-preview-content",
    "lib/project-pdf",
    "lib/workspace-files",
    "lib/workspace-image",
  ],
  projects: [
    "lib/managed-project",
    "lib/on-demand-project",
    "lib/project-data",
    "lib/project-delivery",
    "lib/project-draft",
    "lib/project-mcp",
    "lib/project-mention",
    "lib/worker-loop",
  ],
  games: [
    "lib/game-verification",
    "app/game-reader-worker.test.cjs",
    "app/game-save",
    "lib/handheld/device-games",
    "lib/handheld/twenty-questions",
    "server/twenty-questions-voice",
  ],
  calls: [
    "lib/call-title",
    "lib/family-voice-timing",
    "lib/managed-voice-publication",
    "lib/spoken-draft",
    "server/call-lifecycle",
    "server/call-rules",
    "server/family-skills",
    "lib/handheld/turn-intent",
  ],
  audio: [
    "lib/note-disclosure",
    "app/dictation-audio.test.cjs",
    "server/device-note-speech",
    "server/device-note-transcription",
    "server/openai-speech",
    "server/voice-adpcm",
  ],
  device: ["app/sammy-motion/motion", "server/device-actions", "server/device-check", "server/sammy-device"],
};

export const groups = new Map(
  Object.entries(subjects).map(([subject, files]) => [
    subject,
    files.map((name) => (name.includes(".test.") ? name : name + ".test.ts")),
  ]),
);

export const suites = new Map([
  [
    "--household",
    [
      "household-settings",
      "quiet-hours",
      "instructions",
      "profile-identity",
      "dictation",
      "pending-work",
      "tool-access",
      "location-settings",
    ],
  ],
  ["--enrollment", ["sender-enrollment"]],
  ["--isolation", ["profile-rls", "sammy-threads", "project-conversation", "note-references", "saved-artwork"]],
  ["--privacy", ["browser-privacy"]],
  ["--latency", ["memory-latency"]],
  ["--continuity", ["memory-continuity", "memory-followups"]],
  ["--retry", ["retry-confirmation"]],
  ["--calls", ["device-thread", "live-history"]],
  ["--memory", ["memory", "memory-channels", "profile-memory"]],
  ["--reviews", ["reply-reviews"]],
  ["--chat", ["browser-readiness", "streamed-replies", "project-questions"]],
  ["--projects", ["managed-delivery"]],
  ["--files", ["asset-revisions", "project-attachments", "requested-items", "game-project"]],
  ["--device-context", ["device-context"]],
  ["--voice", ["call-attribution", "call-titles", "device-actions"]],
  ["--google", ["google-workspace", "google-access"]],
  ["--saved", ["saved-versions", "version-access"]],
  ["--history", ["history-scale"]],
]);

const fixturePaths = new Map([
  ["memory-latency", "benchmark-memory.ts"],
  ["profile-rls", "check-profile-rls.mjs"],
  ["note-references", "eval-note-references.ts"],
  ["saved-artwork", "eval-saved-artwork.ts"],
]);

/** @param {string} name */
export function fixtureFile(name) {
  return fixturePaths.get(name) ?? "check-" + name + ".ts";
}
