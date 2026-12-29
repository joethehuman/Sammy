import { privatePreviewResponse } from "../../../../../lib/private-preview-response";
import { householdActor, uuid } from "../../../../../lib/household";
import { mediaAccess, savedThumbnail } from "../../../../../lib/family-media";

export async function GET(request: Request, context: { params: Promise<{ profile: string; id: string }> }) {
  const { profile, id } = await context.params;
  const actor = await householdActor(request.headers);
  const headers = { "Cache-Control": "private, no-store", Vary: "Cookie", "Referrer-Policy": "no-referrer" };
  if (
    !actor ||
    !uuid.test(profile) ||
    !uuid.test(id) ||
    (actor.role === "member" && actor.profileId !== profile)
  ) {
    return new Response(null, { status: 404, headers });
  }
  const query = new URL(request.url).searchParams;
  if (query.get("view") === "thumbnail") {
    try {
      const bytes = await savedThumbnail(
        profile,
        id,
        actor.userId,
        actor.householdId,
        query.get("size") === "large",
      );
      if (bytes) return privatePreviewResponse(request, bytes, headers);
      return new Response(null, { status: 404, headers });
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
  const media = await mediaAccess(profile, id, actor.userId);
  if (!media) return new Response(null, { status: 404, headers });
  const download = query.get("download") === "1";
  const preview = query.get("view") === "preview" && media.kind === "image";
  if (!download && !preview) {
    return new Response(null, { status: 302, headers: { ...headers, Location: media.url } });
  }
  try {
    const source = await fetch(media.url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    if (source.ok && source.body)
      return new Response(source.body, {
        headers: {
          ...headers,
          "Content-Type": media.kind === "pdf" ? "application/pdf" : "image/webp",
          "Content-Disposition":
            media.kind === "pdf"
              ? 'attachment; filename="sammy-document.pdf"'
              : `${download ? "attachment" : "inline"}; filename="sammy-image.webp"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    await source.body?.cancel();
  } catch {
    // The private media store can be temporarily unavailable.
  }
  return new Response(null, { status: 502, headers });
}
