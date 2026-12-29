import { scopedDb } from "./db-scope";
import { householdActor, uuid } from "./household";
import type { ModelSettings } from "./household-models";
import { installation } from "./installation";
import { isSameOrigin } from "./same-origin";
import { parseVoiceSpeed, profileVoices, type VoicePreset } from "./voice-presets";
import { pcmToVoiceWav } from "./voice-speech";

type RenderSample = (voice: VoicePreset, profile: string, speed: number) => Promise<Buffer>;
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const fail = (status: number) => new Response(null, { status, headers });
const attempts = new Map<string, number[]>();

// Only same-origin button presses may request a paid sample. The browser plays
// the finished blob locally. No GET or media range request can start synthesis.
export async function voicePreview(request: Request, render: RenderSample) {
  if (request.method !== "POST") return fail(405);
  if (!isSameOrigin(request)) return fail(403);
  const params = new URL(request.url).searchParams;
  const profile = params.get("profile") ?? "";
  if (!uuid.test(profile)) return fail(404);
  const actor = await householdActor(request.headers);
  if (!actor) return fail(401);
  if (actor.role === "member" && actor.profileId !== profile) return fail(404);
  const voice = profileVoices("managed").find((item) => item.id === params.get("voice"));
  const speed = parseVoiceSpeed(params.get("speed"));
  if (!voice || speed === null) return fail(400);
  const authorization = async () => {
    const {
      rows: [row],
    } = await scopedDb(profile, actor.userId).query<{
      voice_speed: number;
      access_epoch: number;
      models: ModelSettings;
    }>(
      `SELECT voice_speed,access_epoch,public.sammy_household_models() AS models
       FROM profiles WHERE id=$1 AND household_id=$2 AND allow_devices AND NOT public.sammy_quiet_now(id)`,
      [profile, actor.householdId],
    );
    if (!row || !installation(row.models).devices.ready) return;
    if (actor.role !== "owner" && row.voice_speed !== speed) return;
    return row;
  };
  const visible = await authorization();
  if (!visible) return fail(404);
  const recent = (attempts.get(profile) ?? []).filter((time) => time > Date.now() - 60_000);
  if (recent.length >= 12) return fail(429);
  attempts.set(profile, [...recent, Date.now()]);
  try {
    const pcm = await render(voice.id, profile, speed);
    if ((await authorization())?.access_epoch !== visible.access_epoch) return fail(403);
    const wav = pcmToVoiceWav(pcm);
    return new Response(new Uint8Array(wav), {
      headers: { ...headers, "Content-Type": "audio/wav", "Content-Length": String(wav.length) },
    });
  } catch {
    return fail(503);
  }
}
