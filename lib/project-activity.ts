export const projectActivityLabels = {
  preparing: "Working on it…",
  starting: "Working on it…",
  thinking: "Working on it…",
  drafting: "Writing…",
  next_step: "Working on it…",
  using_tool: "Working on it…",
  running_command: "Working on it…",
  reading_files: "Reading…",
  editing_files: "Working on it…",
  searching_web: "Searching the web…",
  reading_web: "Reading a web page…",
  loading_data: "Working on it…",
  making_art: "Creating artwork…",
  finding_art: "Looking for an image…",
  checking_weather: "Checking the weather…",
  google_workspace: "Using Google Workspace…",
  submitting: "Checking my work…",
  saving_work: "Saving…",
} as const;

export type ProjectActivity = keyof typeof projectActivityLabels;

export function isProjectActivity(phase: string): phase is ProjectActivity {
  return Object.hasOwn(projectActivityLabels, phase);
}

export function projectToolActivity(name: unknown): ProjectActivity {
  switch (name) {
    case "bash":
      return "running_command";
    case "read":
    case "glob":
    case "grep":
      return "reading_files";
    case "edit":
    case "write":
    case "apply_patch":
      return "editing_files";
    case "family_search":
    case "websearch":
      return "searching_web";
    case "family_read":
    case "webfetch":
      return "reading_web";
    case "family_dataset":
      return "loading_data";
    case "family_generate_image":
      return "making_art";
    case "family_find_image":
      return "finding_art";
    case "family_weather":
      return "checking_weather";
    case "family_google_action":
    case "family_google_result":
      return "google_workspace";
    case "family_submit_result":
      return "submitting";
    default:
      return "using_tool";
  }
}
