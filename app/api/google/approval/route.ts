import { householdActor } from "../../../../lib/household";
import { isSameOrigin } from "../../../../lib/same-origin";
import {
  continueGmailRead,
  decideGoogleAction,
  readGoogleApprovalCard,
} from "../../../../lib/google-workspace";

export async function GET(request: Request) {
  const actor = await householdActor(request.headers);
  const query = new URL(request.url).searchParams;
  const state =
    actor &&
    (await readGoogleApprovalCard(
      actor,
      query.get("profile") ?? "",
      query.get("turn") ?? "",
      query.get("id") ?? "",
    ));
  return state
    ? Response.json(state, { headers: { "Cache-Control": "private, no-store" } })
    : new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return new Response(null, { status: 403 });
  const actor = await householdActor(request.headers);
  if (!actor) return new Response(null, { status: 404 });
  const query = new URL(request.url).searchParams;
  const profile = query.get("profile") ?? "",
    turn = query.get("turn") ?? "",
    id = query.get("id") ?? "";
  const body = await request.json().catch(() => null);
  if (typeof body?.approve !== "boolean") return new Response(null, { status: 400 });
  const card = await readGoogleApprovalCard(actor, profile, turn, id);
  if (!card) return new Response(null, { status: 404 });
  if (card.status === "complete" && card.gmail === "read" && card.available && body.approve)
    await continueGmailRead(profile, actor.userId, id);
  if (card.status === "pending" && (card.available || !body.approve))
    await decideGoogleAction(actor, id, body.approve, profile);
  return Response.json((await readGoogleApprovalCard(actor, profile, turn, id)) ?? null, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
