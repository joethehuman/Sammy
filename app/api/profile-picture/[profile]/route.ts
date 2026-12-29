import { householdActor, uuid } from "../../../../lib/household";
import { scopedDb } from "../../../../lib/db-scope";

export async function GET(request: Request, { params }: { params: Promise<{ profile: string }> }) {
  const { profile } = await params;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!uuid.test(profile)) return new Response(null, { status: 404, headers });
  const actor = await householdActor(request.headers);
  if (!actor) return new Response(null, { status: 401, headers });
  const { rows } = await scopedDb("", actor.userId).query<{ profile_picture: Buffer | null }>(
    "SELECT profile_picture FROM profiles WHERE id=$1",
    [profile],
  );
  const bytes = rows[0]?.profile_picture;
  return bytes
    ? new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "image/webp" } })
    : new Response(null, { status: 404, headers });
}
