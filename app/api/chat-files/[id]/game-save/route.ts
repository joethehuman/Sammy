import { batteryRamSize } from "../../../../../lib/game-cartridge";
import { boundedBytes } from "../../../../../lib/family-inference";
import { scopedDb } from "../../../../../lib/db-scope";
import { householdActor, uuid } from "../../../../../lib/household";
import { isSameOrigin } from "../../../../../lib/same-origin";

type RouteContext = { params: Promise<{ id: string }> };
const headers = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
};
const empty = (status: number) => new Response(null, { status, headers });
const approved = `f.id=$1 AND f.profile_id=$2 AND p.id=f.profile_id AND p.household_id=$3
  AND EXISTS (SELECT FROM turns t WHERE t.id=f.turn_id AND t.profile_id=f.profile_id
    AND t.status='complete' AND t.reply_withdrawn_at IS NULL)
  AND f.output AND f.family_preview_approved AND f.name ~* '[.]gbc?$'`;

async function gameScope(request: Request, context: RouteContext) {
  const { id } = await context.params;
  const profile = new URL(request.url).searchParams.get("profile") || "";
  if (!uuid.test(id) || !uuid.test(profile)) return;
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) return;
  return {
    db: scopedDb(profile, actor.userId),
    args: [id, profile, actor.householdId],
  };
}

export async function GET(request: Request, context: RouteContext) {
  const scope = await gameScope(request, context);
  if (!scope) return empty(404);
  const {
    rows: [file],
  } = await scope.db.query<{
    game_save_revision: number;
    game_ram: Buffer | null;
  }>(`SELECT f.game_save_revision,f.game_ram FROM chat_files f, profiles p WHERE ${approved}`, scope.args);
  if (!file) return empty(404);
  return new Response(file.game_ram && new Uint8Array(file.game_ram), {
    headers: {
      ...headers,
      "Content-Type": "application/octet-stream",
      ETag: '"' + file.game_save_revision + '"',
    },
  });
}

export async function PUT(request: Request, context: RouteContext) {
  if (!isSameOrigin(request)) return empty(403);
  const scope = await gameScope(request, context);
  if (!scope) return empty(404);
  const tag = /^"(0|[1-9]\d{0,9})"$/.exec(request.headers.get("if-match") || "");
  if (!tag || Number(tag[1]) >= 2147483647) return empty(428);
  const {
    rows: [file],
  } = await scope.db.query<{ ram_code: number; mapper: number }>(
    `SELECT get_byte(f.content,329) AS ram_code,get_byte(f.content,327) AS mapper
     FROM chat_files f,profiles p WHERE ${approved} AND octet_length(f.content)>=336`,
    scope.args,
  );
  if (!file) return empty(404);
  const size = batteryRamSize(file.mapper, file.ram_code);
  if (!size) return empty(422);
  const bytes = await boundedBytes(new Response(request.body, { headers: request.headers }), size).catch(
    () => null,
  );
  if (bytes?.length !== size) return empty(422);
  // Compare and swap in the same statement. Another device can never overwrite
  // a newer cartridge save using the revision it originally loaded.
  const result = await scope.db.query<{ game_save_revision: number }>(
    `UPDATE chat_files f SET game_ram=$4, game_save_revision=f.game_save_revision+1
     FROM profiles p WHERE ${approved} AND f.game_save_revision=$5 RETURNING f.game_save_revision`,
    [...scope.args, bytes, Number(tag[1])],
  );
  return result.rows[0]
    ? new Response(null, {
        status: 204,
        headers: {
          ...headers,
          ETag: '"' + result.rows[0].game_save_revision + '"',
        },
      })
    : empty(412);
}
