import type { PrimaryDecision } from "./primary-action";

export const gamePlayback =
  "The handheld plays only built-in games. It cannot run custom Game Boy Color games. Play those in the web app or on compatible cartridge hardware.";

// Member-facing outcomes. Callers supply action names from the current permission
// checks. Descriptions do not enable actions or establish that a result exists.
export const familyCapabilities = {
  answers: {
    action: "say",
    title: "Conversation",
    description:
      "Answer directly by default. Do not delegate conversation, banter, stories, jokes, word games, general knowledge, interesting facts, hypotheticals, explanations, reasoning or brainstorming.",
  },
  web: {
    action: "search",
    title: "Web search",
    description: "Look up current information and share sources in the conversation.",
  },
  read: {
    action: "read",
    title: "Read a web page",
    description: "Read a public link shared in the conversation.",
  },
  weather: { action: "weather", title: "Weather", description: "Check a forecast for a city or your area." },
  location: {
    action: "location",
    title: "Location",
    description: "Use a saved home location or ask for a city. Browser location requires permission.",
  },
  notes: {
    action: "note",
    title: "Notes",
    description: "Keep a note, link or earlier reply in Saved in the web app.",
  },
  recipes: {
    action: "recipe",
    title: "Recipes",
    description: "Save ingredients and steps in Saved under Notes.",
  },
  recall: {
    action: "recall_search",
    title: "Find it again",
    description: "Find the member’s words across chats and calls, Sammy’s replies here or notes in Saved.",
  },
  memory: {
    action: "memory",
    title: "Memory",
    description:
      "Check saved details or remember, correct or forget them on request. Chat confirms changes after review. Review, edit or remove details in Settings → Memory without deleting chat history.",
  },
  art: {
    action: "generate_image",
    title: "Image generation",
    description: "Make original artwork and find it in Saved under Images.",
  },
  photoEdits: {
    action: "edit_photo",
    title: "Edit a photo",
    description: "Find an existing photo and make a revised copy. Open it in Saved under Images.",
  },
  pdfEdits: {
    action: "edit_pdf",
    title: "Revise a PDF",
    description:
      "Find a saved or attached PDF and make changes to a copy. Open the revised version in Saved under Files.",
  },
  webImages: {
    action: "find_image",
    title: "Web images",
    description: "Find and save an existing image with its source in Saved under Images.",
  },
  pdf: {
    action: "pdf",
    title: "Printable PDFs",
    description: "Make a printable document and open or download it from Saved under Files.",
  },
  alerts: {
    action: "device_alert",
    title: "Handheld alarms and timers",
    description:
      "Ask in a call or voice note to set, check, change or cancel a timer or one-time alarm. Each handheld supports one of each.",
  },
  google: {
    action: "google_action",
    title: "Google Workspace",
    description:
      "Read enabled Google files directly. Ask in chat for each file write. Gmail actions require approval.",
  },
  projects: {
    action: "project",
    title: "Ongoing projects",
    description:
      "Start, check, revise or stop a project. Its helper can work while you talk. Follow progress in its web app thread.",
  },
  downloads: {
    action: "project",
    title: "Project results",
    description:
      "Projects return answers or files. Downloads appear in the project and original chat. Find documents in Saved under Files.",
  },
  files: {
    action: "workspace",
    title: "Read a file",
    description: "In the web app, attach a file to a chat and ask Sammy to work with it.",
  },
  charts: {
    action: "project",
    title: "Charts from data",
    description: "Ask for a chart from numbers you give Sammy or a spreadsheet you attach in the web app.",
  },
  code: {
    action: "project",
    title: "Write code",
    description:
      "Read and copy finished source in the web app’s project code reader. Ask for changes in the same project.",
  },
  cartridges: {
    action: "project",
    title: "Make a Game Boy Color game",
    description:
      "Request a custom Game Boy Color game in a project by voice or web. In the web app, open it in chat or Saved → Chromatic and press Play. Download the ROM for compatible hardware. Writing it requires a separate cartridge writer.",
  },
} as const satisfies Record<string, { action: PrimaryDecision["kind"]; title: string; description: string }>;

export const handheldGames = {
  swims: {
    name: "Sammy Swims",
    description: "The swim game. Tap to swim through gaps and dodge fish and coral.",
  },
  questions: {
    name: "Twenty Questions",
    description:
      "The guessing game on a live call. Pick a secret and say ready. Sammy gets up to twenty questions, including guesses.",
  },
  hoops: {
    name: "Sammy Hoops",
    description:
      "Shoot baskets. Swipe straight up to shoot a basketball at a fixed hoop. The first shot starts a 30-second round. Longer, faster swipes go farther.",
  },
} as const;

// Explore and all three conversation surfaces share the physical controls.
const listeningCue = "Wait for the bright blue ring and “Listening” before you speak.";
export const handheldControls = {
  wake: "If the screen is dark, either button just wakes it. At home, tap the lower button to turn it off.",
  call: `Tap the upper button. ${listeningCue} Tap again to hang up.`,
  note: "Hold the upper button. Speak when the ring turns red. Release to send. Tap the lower button to cancel or stop playback.",
  home: "Swipe right for Games, left for alarms and timers, down from the top for Settings. Tap the upper button to return home.",
} as const;

// Keep the idle call instruction out of active calls. A tap would hang up.
const helpScope =
  "Handheld help only on request, without acting. No live access to screen, battery level, connection, volume or brightness. Settings are manual.";
export const handheldHelp = [
  "Voice note",
  handheldControls.note,
  handheldControls.home,
  "Tap a game to play.",
  "Battery in Settings. Tap or drag four bars per row. Right raises Volume (no mute) or Brightness. Left lowers it.",
  "Home dot green with Wi-Fi, red without. Red speech bubble for recent voice failure on Wi-Fi until recovery (45 seconds max). Amber battery means low charge while discharging.",
  "Live call in main Sammy chat (web) opens the transcript.",
].join("\n");

export const handheldHelpAtHome = [
  helpScope,
  "From idle home (end any call first)",
  handheldControls.wake,
  "Call",
  handheldControls.call,
  handheldHelp,
].join("\n");

export const handheldHelpOnCall = [
  helpScope,
  `You’re already on a call. When explaining how to call, warn first that tapping the upper button now hangs up this call. Only from idle home with the screen on does that tap start the next call. ${listeningCue}`,
  "After hanging up, from home",
  handheldControls.wake,
  handheldHelp,
  "If asked to adjust volume or brightness, first say you can’t change it. They must hang up, pull down from the top of home and use Settings themselves.",
].join("\n");

export const handheldHelpFromWeb = [
  handheldHelpAtHome,
  "On a compatible handheld device, ask for a game on a call. Voice notes can also start Swims or Hoops.",
  familyCapabilities.alerts.description,
  "The web app cannot launch a handheld game or set a handheld alert.",
  ...Object.values(handheldGames).map(({ name, description }) => `${name}: ${description}`),
].join(" ");

// Conversation belongs to Live itself, outside the backend tool list and its updates.
function enabledCapabilities(actions: readonly string[]) {
  const enabled = new Set(actions);
  return Object.values(familyCapabilities).filter(({ action }) => action !== "say" && enabled.has(action));
}

export function availableCapabilityLabels(actions: readonly string[]): string[] {
  return enabledCapabilities(actions).map(({ title }) => title);
}

export function availableCapabilityGuidance(actions: readonly string[]): string {
  const descriptions: string[] = enabledCapabilities(actions).map(({ description }) => description);
  if (!actions.includes("project"))
    descriptions.push(
      "Starting or revising projects, including making new Game Boy games, is unavailable in this conversation.",
    );
  return descriptions.join("\n");
}
