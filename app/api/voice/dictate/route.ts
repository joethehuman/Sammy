import { scopedDb } from "../../../../lib/db-scope";
import { dictationMaxBytes } from "../../../../lib/dictation";
import { householdActor, uuid } from "../../../../lib/household";
import { dictationEnabled, transcribeRecording } from "../../../../lib/openai-dictation";
import { isSameOrigin } from "../../../../lib/same-origin";
import { PCM_TYPE, readVoiceBody, validPcmClip, VoiceBodyTooLarge } from "../../../../lib/voice-speech";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const fail = (status: number) => new Response(null, { status, headers });
// Bound concurrent uploads and repeated provider calls per profile on this web process.
const active = new Set<string>();
const attempts = new Map<string, number[]>();

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return fail(403);
  if (!dictationEnabled()) return fail(404);
  const actor = await householdActor(request.headers);
  if (!actor) return fail(401);
  const profile = new URL(request.url).searchParams.get("profile") ?? "";
  if (!uuid.test(profile) || (actor.role === "member" && actor.profileId !== profile)) return fail(404);
  if (request.headers.get("content-type") !== PCM_TYPE) return fail(415);
  if (Number(request.headers.get("content-length")) > dictationMaxBytes) return fail(413);
  const readAccess = async () =>
    (
      await scopedDb(profile, actor.userId).query<{
        quiet: boolean;
        allow_dictation: boolean;
        access_epoch: number;
      }>(
        `SELECT public.sammy_quiet_now(id) AS quiet,allow_dictation,access_epoch
      FROM profiles WHERE id=$1 AND household_id=$2`,
        [profile, actor.householdId],
      )
    ).rows[0];
  const access = await readAccess();
  if (!access) return fail(404);
  if (access.quiet || !access.allow_dictation) return fail(403);
  const stillAllowed = async () => {
    const now = await readAccess();
    return now?.allow_dictation && !now.quiet && now.access_epoch === access.access_epoch;
  };
  const recent = (attempts.get(profile) ?? []).filter((start) => start > Date.now() - 60_000);
  if (active.has(profile) || recent.length >= 12) return fail(429);
  active.add(profile);
  let pcm: Buffer | undefined;
  try {
    pcm = await readVoiceBody(
      request.body,
      dictationMaxBytes,
      AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    );
    if (!validPcmClip(pcm, dictationMaxBytes)) return fail(422);
    if (!(await stillAllowed())) return fail(403);
    attempts.set(profile, [...recent, Date.now()]);
    const text = await transcribeRecording(pcm, profile, request.signal);
    if (!(await stillAllowed())) return fail(403);
    return text ? Response.json({ text }, { headers }) : fail(422);
  } catch (error) {
    return fail(error instanceof VoiceBodyTooLarge ? 413 : 503);
  } finally {
    pcm?.fill(0);
    active.delete(profile);
  }
}
