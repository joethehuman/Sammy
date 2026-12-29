import { createHash } from "node:crypto";

// Call only after the route has authorized access to these exact preview bytes.
export function privatePreviewResponse(request: Request, bytes: Buffer, baseHeaders: HeadersInit) {
  const etag = '"' + createHash("sha256").update(bytes).digest("base64url") + '"';
  const headers = new Headers(baseHeaders);
  headers.set("Cache-Control", "private, no-cache");
  headers.set("Vary", "Cookie");
  headers.set("ETag", etag);
  const matches = request.headers
    .get("If-None-Match")
    ?.split(",")
    .some((value) => {
      const tag = value.trim();
      return tag === "*" || tag.replace(/^W\//, "") === etag;
    });
  if (matches) return new Response(null, { status: 304, headers });
  headers.set("Content-Type", "image/jpeg");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(new Uint8Array(bytes), { headers });
}
