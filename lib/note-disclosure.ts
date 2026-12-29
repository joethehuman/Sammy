// Accept the effective profile projected by workspaceContext, including operator settings.
export function noteDisclosure(profile?: { allow_devices: boolean; stream_notes: boolean }) {
  if (!profile)
    return "A handheld sends voice notes to this server as you record. By default OpenAI receives the recording after release. With early transcription, OpenAI may hear audio even if you cancel.";
  if (!profile.allow_devices) return "Handheld calls and voice notes are unavailable for this profile.";
  return profile.stream_notes
    ? "Your handheld sends notes to this server while you record. OpenAI can receive audio before you release the button, even if you cancel."
    : "Your handheld sends notes to this server while you record. OpenAI receives the note only after you release the button. Cancel before release to keep it from OpenAI.";
}
