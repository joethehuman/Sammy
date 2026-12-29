import { createHmac, timingSafeEqual } from "node:crypto";

type ProjectToolScope = { profileId: string; turnId: string; sessionId: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function signature(body: string) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("Project tool signing key unavailable");
  return createHmac("sha256", secret)
    .update("sammy:project-tools:v1:" + body)
    .digest("base64url");
}

// The route rechecks the live binding and active job on every call. A retired
// session cannot reuse its capability, even when a project resumes elsewhere.
export function issueProjectToolToken({ profileId, turnId, sessionId }: ProjectToolScope) {
  if (![profileId, turnId, sessionId].every((value) => uuid.test(value)))
    throw new Error("Invalid project tool scope");
  const body = [profileId, turnId, sessionId].join(".");
  return body + "." + signature(body);
}

export function readProjectToolToken(token: string): ProjectToolScope | null {
  const parts = token.split(".");
  if (
    parts.length !== 4 ||
    !parts.slice(0, 3).every((value) => uuid.test(value)) ||
    !/^[A-Za-z0-9_-]{43}$/.test(parts[3])
  )
    return null;
  const [profileId, turnId, sessionId, mac] = parts;
  if ((process.env.BETTER_AUTH_SECRET?.length ?? 0) < 32) return null;
  const expected = signature(parts.slice(0, 3).join("."));
  return timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ? { profileId, turnId, sessionId } : null;
}
