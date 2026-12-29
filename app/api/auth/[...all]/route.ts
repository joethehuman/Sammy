import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "../../../../lib/auth";

export function GET(request: Request) {
  return toNextJsHandler(getAuth()).GET(request);
}
export async function POST(request: Request) {
  const endpoint = new URL(request.url).pathname.replace(/\/+$/, "");
  if (!["/api/auth/sign-in/email", "/api/auth/sign-in/username", "/api/auth/sign-out"].includes(endpoint)) {
    return new Response(null, { status: 404 });
  }
  return toNextJsHandler(getAuth()).POST(request);
}
