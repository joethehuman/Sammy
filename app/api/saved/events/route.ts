import { streamSignal } from "../../../../lib/http-streams";
import { scopedDb } from "../../../../lib/db-scope";
import { householdActor, uuid } from "../../../../lib/household";
import { savedVersion } from "../../../../lib/family-content";
import { watchSaved } from "../../../../lib/saved-watcher";

const headers = { "Cache-Control": "private, no-store, no-transform", Vary: "Cookie" };

export async function GET(request: Request) {
  const profile = new URL(request.url).searchParams.get("profile") ?? "";
  if (!uuid.test(profile)) return new Response(null, { status: 400, headers });
  const actor = await householdActor(request.headers);
  const missing = () => new Response(null, { status: 404, headers });
  if (!actor || (actor.role === "member" && actor.profileId !== profile)) return missing();
  const db = scopedDb(profile, actor.userId);
  let revision = await savedVersion(db, profile);
  if (revision === undefined) return missing();

  const signal = streamSignal(request.signal);
  const encode = new TextEncoder();
  let dispose: () => void;
  const body = new ReadableStream({
    start(controller) {
      let closed = false,
        busy = false,
        again = false;
      function close() {
        if (closed) return;
        dispose();
        controller.close();
      }
      async function check() {
        if (busy || closed) {
          again = true;
          return;
        }
        busy = true;
        try {
          const current = await savedVersion(db, profile);
          if (closed) return;
          if (current === undefined) {
            close();
            return;
          }
          if (current !== revision) {
            revision = current;
            controller.enqueue(encode.encode("data: " + current + "\n\n"));
          }
        } catch {
          close();
        } finally {
          busy = false;
          if (again && !closed) {
            again = false;
            void check();
          }
        }
      }
      const unwatch = watchSaved(() => {
        void check();
      });
      const keepalive = setInterval(() => controller.enqueue(encode.encode(": ping\n\n")), 15_000);
      // EventSource renews the stream and rechecks the session on reconnect.
      const end = setTimeout(close, 50_000);
      dispose = () => {
        closed = true;
        unwatch();
        clearTimeout(end);
        clearInterval(keepalive);
        signal.removeEventListener("abort", close);
      };
      if (signal.aborted) {
        close();
        return;
      }
      signal.addEventListener("abort", close, { once: true });
      controller.enqueue(encode.encode("retry: 2000\ndata: " + revision + "\n\n"));
      void check();
    },
    cancel() {
      dispose();
    },
  });
  return new Response(body, {
    headers: { ...headers, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" },
  });
}
