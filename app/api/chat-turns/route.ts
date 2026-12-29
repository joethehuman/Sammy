import { householdActor, uuid } from "../../../lib/household";
import { isSameOrigin } from "../../../lib/same-origin";
import { sendBrowserTurn } from "../../../lib/send-browser-turn";
import { workspaceLimit } from "../../../lib/workspace-files";

const headers = { "Cache-Control": "private, no-store" };
const multipartLimit = workspaceLimit + 1024 * 1024;

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return new Response(null, { status: 403, headers });
  }
  const actor = await householdActor(request.headers);
  if (!actor) return new Response(null, { status: 401, headers });

  const contentType = request.headers.get("content-type");
  if (contentType?.split(";", 1)[0].trim().toLowerCase() !== "multipart/form-data" || !request.body) {
    return new Response(null, { status: 415, headers });
  }
  if (Number(request.headers.get("content-length")) > multipartLimit) {
    return new Response(null, { status: 413, headers });
  }

  let size = 0;
  const body = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > multipartLimit) controller.error(new Error("Chat request is too large."));
        else controller.enqueue(chunk);
      },
    }),
  );
  const form = await new Response(body, { headers: { "Content-Type": contentType } })
    .formData()
    .catch(() => null);
  if (!form) return new Response(null, { status: size > multipartLimit ? 413 : 400, headers });
  const profile = form.get("profile");
  if (typeof profile !== "string" || !uuid.test(profile)) return new Response(null, { status: 400, headers });
  if (actor.role === "member" && actor.profileId !== profile)
    return new Response(null, { status: 404, headers });

  return Response.json(await sendBrowserTurn(form, actor.userId, profile), { headers });
}
