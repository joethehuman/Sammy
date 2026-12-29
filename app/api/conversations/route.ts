import { after } from "next/server";
import {
  readCallTranscript,
  readHistoryVersions,
  readThread,
  readThreads,
  readTurns,
} from "../../../lib/chat-history";
import { scopedDb } from "../../../lib/db-scope";
import { householdActor, uuid } from "../../../lib/household";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

function validActivity(activity: string) {
  // Keep the database's microseconds for the cursor comparison.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(activity)) return false;
  const date = new Date(activity.slice(0, 23) + "Z");
  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 23) === activity.slice(0, 23) &&
    activity.slice(0, 4) !== "0000"
  );
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const profile = params.get("profile") ?? "";
  const conversation = params.get("conversation");
  const before = params.get("before") ?? "";
  const activity = params.get("activity") ?? "";
  const legacySidebar = conversation === null && params.get("sidebar") === "1";
  const legacyLatest = conversation !== null && params.get("latest") === "1";
  const versions = params.get("versions") === "1";
  const first = params.get("first") === "1";
  const transcript = params.get("transcript"),
    afterMessage = params.get("afterMessage");
  const ids = params.get("reviews")?.split(",");
  if (
    !uuid.test(profile) ||
    (conversation !== null && !uuid.test(conversation)) ||
    (transcript !== null && (conversation === null || !uuid.test(transcript))) ||
    (afterMessage !== null && (!transcript || !uuid.test(afterMessage))) ||
    [versions, legacySidebar, legacyLatest, first, Boolean(ids), Boolean(before), Boolean(transcript)].filter(
      Boolean,
    ).length !== 1 ||
    (ids && (ids.length > (conversation === null ? 25 : 30) || !ids.every((id) => uuid.test(id)))) ||
    (before && (!uuid.test(before) || (conversation === null && !validActivity(activity))))
  ) {
    return new Response(null, { status: 400, headers });
  }

  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) {
    return new Response(null, { status: 404, headers });
  }
  const db = scopedDb(profile, actor.userId);
  if (transcript && conversation) {
    const page = await readCallTranscript(
      db,
      profile,
      conversation,
      transcript,
      afterMessage ?? undefined,
      after,
    );
    return page ? Response.json(page, { headers }) : new Response(null, { status: 404, headers });
  }
  // Older tabs can finish the transition to the new client during a release.
  if (legacyLatest) {
    const {
      rows: [row],
    } = await db.query(
      `SELECT (SELECT id FROM turns WHERE profile_id=c.profile_id AND conversation_id=c.id
       ORDER BY created_at DESC,id DESC LIMIT 1) AS latest FROM conversations c WHERE c.profile_id=$1 AND c.id=$2`,
      [profile, conversation],
    );
    return row ? Response.json(row, { headers }) : new Response(null, { status: 404, headers });
  }
  if (versions || legacySidebar) {
    const value = await readHistoryVersions(db, profile, conversation ?? undefined);
    return value
      ? Response.json(legacySidebar ? { latest: value.sidebar } : value, { headers })
      : new Response(null, { status: 404, headers });
  }
  if (conversation !== null) {
    const thread = await readThread(db, profile, conversation, after);
    if (!thread) return new Response(null, { status: 404, headers });
    const page = await readTurns(db, profile, conversation, before || undefined, after, ids);
    return Response.json(first ? { page, thread } : page, { headers });
  }
  const visible = await db.query("SELECT 1 FROM profiles WHERE id=$1", [profile]);
  if (!visible.rowCount) return new Response(null, { status: 404, headers });
  const cursor = before ? { id: before, activity, pinned: params.get("pinned") === "1" } : undefined;
  return Response.json(await readThreads(db, profile, cursor, params.get("chats") === "archived", after, ids), {
    headers,
  });
}

export async function POST(request: Request) {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415, headers });
  }
  const body = await request.json().catch(() => null);
  const { profile, conversation, activity } = body ?? {};
  if (
    typeof profile !== "string" ||
    !uuid.test(profile) ||
    typeof conversation !== "string" ||
    !uuid.test(conversation) ||
    typeof activity !== "string" ||
    !validActivity(activity)
  ) {
    return new Response(null, { status: 400, headers });
  }
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) {
    return new Response(null, { status: 404, headers });
  }
  await scopedDb(profile, actor.userId).query(
    `UPDATE conversations SET sidebar_read_at=$3 WHERE profile_id=$1 AND id=$2 AND NOT is_main
       AND sidebar_read_at<$3::timestamptz AND $3::timestamptz<=clock_timestamp()`,
    [profile, conversation, activity],
  );
  return new Response(null, { status: 204, headers });
}
