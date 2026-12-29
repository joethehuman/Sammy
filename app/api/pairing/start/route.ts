import { devicePairingEnabled, startDevicePairing } from "../../../../lib/pairing";

export async function POST(request: Request) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (!devicePairingEnabled()) return new Response(null, { status: 404, headers });

  const previous = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  const pairing = await startDevicePairing(previous?.[1]);
  if (pairing.status !== 201) {
    if (pairing.status === 429) headers.set("Retry-After", "60");
    return new Response(null, { status: pairing.status, headers });
  }
  const { id, code, pollToken, expiresAt } = pairing;
  return Response.json({ id, code, pollToken, expiresAt }, { status: 201, headers });
}
