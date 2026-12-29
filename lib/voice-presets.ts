import type { ConversationMode } from "./conversation-mode";

export const voiceSpeed = { min: 75, max: 125 } as const;

export function parseVoiceSpeed(raw: string | null) {
  if (!raw || !/^\d{2,3}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= voiceSpeed.min && value <= voiceSpeed.max ? value : null;
}

// Stored preset IDs stay stable across provider and display name changes.
const voiceChoices = [
  { id: "masculine", base: "masculine" },
  { id: "balanced", base: "balanced" },
  { id: "am_puck", base: "masculine" },
  { id: "am_onyx", base: "masculine" },
  { id: "feminine", base: "feminine" },
  { id: "af_bella", base: "feminine" },
  { id: "af_nova", base: "feminine" },
] as const;

export const openAIVoices = {
  balanced: "marin",
  masculine: "cedar",
  feminine: "coral",
  am_puck: "echo",
  am_onyx: "ash",
  af_bella: "shimmer",
  af_nova: "sage",
} as const;

export function profileVoices(mode: ConversationMode) {
  if (mode !== "managed") return [];
  return voiceChoices.map(({ id }) => ({
    id,
    label: openAIVoices[id][0].toUpperCase() + openAIVoices[id].slice(1),
  }));
}

export function baseVoice(voice: VoicePreset) {
  return voiceChoices.find(({ id }) => id === voice)?.base ?? "balanced";
}

export const avatarPresets = [
  { id: "reef-blue", label: "Blue Sammy" },
  { id: "reef-green", label: "Green Sammy" },
  { id: "reef-pink", label: "Pink Sammy" },
  { id: "reef-robot", label: "Robot Sammy" },
  { id: "reef-punk", label: "Punk Sammy" },
  { id: "reef-x-ray", label: "X-Ray Sammy" },
  { id: "reef-pony", label: "Pony Sammy" },
] as const;

export type VoicePreset = (typeof voiceChoices)[number]["id"];
export type AvatarPreset = (typeof avatarPresets)[number]["id"];
