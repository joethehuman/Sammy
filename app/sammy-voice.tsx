import { baseVoice, profileVoices } from "../lib/voice-presets";
import type { HouseholdProfile } from "./household-panels";
import { VoiceSelect } from "./voice-select";

// Both entry points offer the same voices and samples. Only the admin
// settings page exposes speed. The action also verifies that permission.
export function SammyVoice({
  profile,
  manage = false,
}: {
  profile: Pick<HouseholdProfile, "id" | "voice_preset" | "voice_speed" | "allow_devices">;
  manage?: boolean;
}) {
  const options = profileVoices("managed");
  const selected = options.some(({ id }) => id === profile.voice_preset)
    ? profile.voice_preset
    : baseVoice(profile.voice_preset);
  return (
    <VoiceSelect
      key={[profile.id, selected, profile.voice_speed].join("/")}
      initialSpeed={profile.voice_speed}
      profile={profile.id}
      initial={selected}
      options={options}
      preview={profile.allow_devices}
      canEditSpeed={manage}
    />
  );
}
