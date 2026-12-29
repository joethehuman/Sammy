import { isSameOrigin } from "../../../lib/same-origin";
import { copyVersion } from "../../../lib/version-copy";
import { hasAssetVersions, isAssetRef } from "../../../lib/asset-reference";
import { scopedDb } from "../../../lib/db-scope";
import { householdActor, uuid } from "../../../lib/household";
import { assetVersions, findAsset, versionPage } from "../../../lib/revisable-assets";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const unavailable = () => new Response(null, { status: 404, headers });

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const profileId = params.get("profile") ?? "";
  const ref = params.get("asset");
  if (!uuid.test(profileId) || !isAssetRef(ref)) return unavailable();
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profileId)) return unavailable();
  const db = scopedDb(profileId, actor.userId);
  const {
    rows: [profile],
  } = await db.query<{ context_revision: number }>(
    "SELECT context_revision FROM profiles WHERE id=$1 AND household_id=$2",
    [profileId, actor.householdId],
  );
  if (!profile) return unavailable();
  const area = { profileId, revision: profile.context_revision, selectedRef: ref };
  const asset = await findAsset(db, area, ref);
  if (!asset || !hasAssetVersions(asset.kind)) return unavailable();
  const before = params.has("before") ? Number(params.get("before")) : undefined;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || before > 2147483647))
    return unavailable();
  const versions = await assetVersions(db, area, asset, before);
  return Response.json(versionPage(versions), { headers });
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  const actor = await householdActor(request.headers);
  if (!actor) return unavailable();
  const body = await request.json().catch(() => null);
  if (
    !body ||
    typeof body.profile !== "string" ||
    !uuid.test(body.profile) ||
    !isAssetRef(body.ref) ||
    typeof body.requestId !== "string" ||
    !uuid.test(body.requestId) ||
    (body.operation !== "restore" && body.operation !== "fork") ||
    (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 80)) ||
    (actor.role === "member" && actor.profileId !== body.profile)
  )
    return unavailable();
  const db = scopedDb(body.profile, actor.userId);
  if (
    !(await db.query("SELECT FROM profiles WHERE id=$1 AND household_id=$2", [body.profile, actor.householdId]))
      .rowCount
  )
    return unavailable();
  const result = await copyVersion(
    { userId: actor.userId },
    {
      profileId: body.profile,
      requestId: body.requestId,
      ref: body.ref,
      operation: body.operation,
      title: body.title?.trim(),
    },
    request.signal,
  );
  if (!result) return unavailable();
  return Response.json(result, { headers, status: "error" in result ? 409 : 200 });
}
