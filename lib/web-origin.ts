export function webOrigin(raw?: string) {
  try {
    const url = new URL(raw ?? "");
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      (url.protocol === "https:" || (local && url.protocol === "http:")) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    )
      return url;
  } catch {
    /* A missing or malformed origin needs setup. */
  }
}
