import { Check } from "lucide-react";
import { avatarPresets, type AvatarPreset } from "../lib/voice-presets";
import { Sammy } from "./sammy";

export function AvatarOptions({
  avatar,
  onSelect,
}: {
  avatar: AvatarPreset;
  onSelect?: (avatar: AvatarPreset) => void;
}) {
  return (
    <fieldset className="avatar-options">
      <legend>Sammy’s appearance</legend>
      <div>
        {avatarPresets.map(({ id, label }) => (
          <label key={id} className="avatar-option">
            <input
              type="radio"
              name="avatarPreset"
              value={id}
              required
              {...(onSelect
                ? { checked: id === avatar, onChange: () => onSelect(id) }
                : { defaultChecked: id === avatar })}
            />
            <Check className="avatar-check" aria-hidden />
            <Sammy avatar={id} size={64} />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
