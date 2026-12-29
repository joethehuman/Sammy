import { profileTimeZone } from "./profile-identity";

// Both the initial profile read and the visible-tab check use the same fields.
// Ordinary turn and device activity should never invalidate the entire layout.
export const profileViewVersion = `md5(ROW(p.name,p.profile_slug,p.color,p.picture_version,${profileTimeZone},
  p.avatar_preset,p.conversation_mode,p.quiet_start,p.quiet_end,p.allow_workspace,p.allow_web,p.allow_images,
  p.identity_revision,p.location_revision,p.stream_notes,p.access_epoch,p.memory_enabled,p.allow_auto_memory,p.use_current_location,p.weather_units,
  p.weather_default_city,p.voice_preset,p.voice_speed,p.alternate_voice)::text)`;
