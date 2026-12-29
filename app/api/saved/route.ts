import {
  readSavedItems,
  readSavedNote,
  savedItemKinds,
  savedPageSize,
  savedVersion,
  type SavedCursor,
} from "../../../lib/family-content";
import { scopedDb } from "../../../lib/db-scope";
import { recipeMarkdown } from "../../../lib/family-recipe";
import { householdActor, uuid } from "../../../lib/household";
import { savedFilter } from "../../../lib/saved-filters";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const profile = params.get("profile") ?? "";
  const note = params.get("note");
  const pages = Number(params.get("pages") ?? 1);
  const ids = params.get("ids")?.split(",");
  const at = params.get("at");
  const id = params.get("id") ?? "";
  const cursorKind = params.get("cursorKind");
  const kind = savedItemKinds.find((value) => value === cursorKind);
  if (
    !Number.isInteger(pages) ||
    pages < 1 ||
    pages > 4 ||
    !uuid.test(profile) ||
    (note !== null && !uuid.test(note)) ||
    (ids && (ids.length > savedPageSize || !ids.every((value) => uuid.test(value)))) ||
    (at !== null &&
      (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) ||
        Number.isNaN(Date.parse(at)) ||
        new Date(at).toISOString().slice(0, 23) !== at.slice(0, 23) ||
        at.startsWith("0000") ||
        !uuid.test(id) ||
        !kind))
  ) {
    return new Response(null, { status: 400, headers });
  }
  const actor = await householdActor(request.headers);
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) {
    return new Response(null, { status: 404, headers });
  }
  if (note) {
    const saved = await readSavedNote(profile, actor.userId, note);
    if (saved && params.get("download") === "1") {
      const filename = (saved.title.replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || "Note") + ".md";
      const body = recipeMarkdown(saved.body ?? "", "note") ?? saved.body;
      return new Response(["# " + saved.title, saved.description, body].filter(Boolean).join("\n\n") + "\n", {
        headers: {
          ...headers,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replace(/'/g, "%27"),
        },
      });
    }
    return saved ? Response.json(saved, { headers }) : new Response(null, { status: 404, headers });
  }
  const version = await savedVersion(scopedDb(profile, actor.userId), profile);
  if (version === undefined) return new Response(null, { status: 404, headers });
  const before: SavedCursor | undefined = at && kind ? { at, id, kind } : undefined;
  return Response.json(
    await readSavedItems(profile, actor.userId, {
      before,
      ids,
      pages,
      version,
      kind: savedFilter(params.get("kind")),
      search: params.get("q") ?? "",
    }),
    { headers },
  );
}
