export function localWorkspacePath(value?: string) {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f]/.test(value)) return "/";
  const url = new URL(value, "http://workspace.invalid");
  if (url.pathname.startsWith("//") || url.pathname === "/sign-in" || url.pathname.startsWith("/api/"))
    return "/";
  return url.pathname + url.search + url.hash;
}

export function signInUrl(destination: string) {
  const path = localWorkspacePath(destination);
  return path === "/" ? "/sign-in" : "/sign-in?" + new URLSearchParams({ next: path });
}
