/** UI, queries and writes share this fixed list. Never use form keys as SQL identifiers. */
export const features = [
  "web",
  "images",
  "workspace",
  "weather",
  "location",
  "google",
  "dictation",
  "devices",
] as const;
export type Feature = (typeof features)[number];
export type Allowed = Record<`allow_${Feature}`, boolean>;
export type ProfileChoices = Record<`permit_${Feature}`, boolean>;
export type Access = Record<Feature, boolean>;
export type MemoryMode = "off" | "manual" | "automatic";

export const controls: Record<Feature, { label: string; detail: string }> = {
  web: {
    label: "Web search & browsing",
    detail:
      "Allow public searches, reading links, online image searches and project research. Other services such as AI answers and weather have separate connections.",
  },
  images: {
    label: "Image creation & editing",
    detail:
      "Send prompts and selected pictures to the configured image and review providers. Generative photo edits require OpenAI Direct. Turn off both this and Projects & files to prevent inspection of saved pictures.",
  },
  workspace: {
    label: "Projects & files",
    detail:
      "Allow file uploads, printable PDFs and remote project computers. A helper may receive the assignment, selected files and approved tools. Saved pictures can be inspected even if image creation is off.",
  },
  weather: {
    label: "Weather",
    detail:
      "Request forecasts for a named place or saved home city. Weather services receive the place or coordinates needed for the forecast.",
  },
  location: {
    label: "Current location",
    detail:
      "Let a member opt in to browser location for a request. The browser also asks permission. This does not enable GPS on a handheld.",
  },
  google: {
    label: "Google Workspace",
    detail:
      "Let members connect their own accounts. File reads can happen without another prompt. Writes and every Gmail action require approval. Turning this off requires reconnecting later.",
  },
  dictation: {
    label: "Browser dictation",
    detail:
      "Send a stopped recording to OpenAI for transcription. Cancel while recording to discard it. The member can edit the transcript before sending.",
  },
  devices: {
    label: "Handheld voice",
    detail:
      "Anyone holding a paired device can speak as this profile. Live calls send audio to OpenAI continuously. The server receives notes while recording. Turning this off revokes existing pairings.",
  },
};

export function accessFrom(row: Allowed): Access {
  return Object.fromEntries(features.map((id) => [id, row[`allow_${id}`]])) as Access;
}

export function profileChoices(row: ProfileChoices): Access {
  return Object.fromEntries(features.map((id) => [id, row[`permit_${id}`]])) as Access;
}

export function accessState(enabled: boolean, permitted: boolean, configured: boolean) {
  if (!permitted) return "Off for this profile";
  if (!enabled) return "Off for everyone";
  return configured ? "Allowed now" : "Setup required";
}

export function memoryChoice(row: { memory_enabled: boolean; allow_auto_memory: boolean }): MemoryMode {
  return !row.memory_enabled ? "off" : row.allow_auto_memory ? "automatic" : "manual";
}

// A tool that is unavailable today may already have permission for later.
export function profileAccessSummary(
  household: Access,
  choices: Access,
  services: Record<Feature, { ready: boolean }>,
) {
  const available: Feature[] = [];
  const future: Feature[] = [];
  const restricted: Feature[] = [];
  for (const id of features) {
    if (!choices[id]) restricted.push(id);
    else if (household[id] && services[id].ready) available.push(id);
    else future.push(id);
  }
  return { available, future, restricted };
}
