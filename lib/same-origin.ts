export function isSameOrigin(request: Request) {
  // A browser reports the origin it actually loaded, including on a custom domain.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";

  // App Platform terminates TLS before forwarding to the Node server.
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
  return (
    (protocol === "https" || protocol === "http") && request.headers.get("origin") === `${protocol}://${host}`
  );
}
