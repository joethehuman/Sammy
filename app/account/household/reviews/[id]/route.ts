import { scopedDb } from "../../../../../lib/db-scope";
import { householdActor, uuid } from "../../../../../lib/household";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = new URL(request.url).searchParams.get("profile");
  const actor = await householdActor(request.headers);
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (actor?.role !== "owner" || !profile || !uuid.test(profile) || !uuid.test(id))
    return new Response(null, { status: 404, headers });
  const {
    rows: [review],
  } = await scopedDb(profile, actor.userId).query<{ filename: string; content: Buffer }>(
    "SELECT filename,content FROM project_reviews WHERE profile_id=$1 AND id=$2 AND content IS NOT NULL",
    [profile, id],
  );
  if (!review) return new Response(null, { status: 404, headers });
  return new Response(new Uint8Array(review.content), {
    headers: {
      ...headers,
      "Content-Type": "application/octet-stream",
      "Content-Disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(review.filename).replace(/'/g, "%27"),
    },
  });
}
