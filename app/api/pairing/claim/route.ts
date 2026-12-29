import { claimDevicePairing, devicePairingEnabled } from "../../../../lib/pairing";
import { readVoiceBody, VoiceBodyTooLarge } from "../../../../lib/voice-speech";

export async function POST(request: Request) {
  const headers = new Headers({ "Cache-Control": "private, no-store", Vary: "Authorization" });
  function empty(status: number) {
    if (status === 202 || status === 429) headers.set("Retry-After", "1");
    return new Response(null, { status, headers });
  }

  const bearer = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  if (!devicePairingEnabled() || !bearer) return empty(404);
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return empty(415);
  }

  let id: unknown;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3_000)]);
    const body = await readVoiceBody(request.body, 128, signal);
    id = JSON.parse(body.toString("utf8"))?.id;
  } catch (error) {
    return empty(error instanceof VoiceBodyTooLarge ? 413 : 400);
  }
  if (typeof id !== "string") return empty(400);

  const result = await claimDevicePairing(id, bearer[1]);
  if (result.status !== 200) return empty(result.status);
  return Response.json(
    { token: result.token, profileName: result.profileName, expiresAt: result.expiresAt },
    { headers },
  );
}
