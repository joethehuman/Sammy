// Only preloaded by the disposable demo launcher. A provider key or a different
// database must never be able to select this fixture on a real server.
const { lstatSync } = require("node:fs");
const { Socket } = require("node:net");
const { basename, dirname, join } = require("node:path");

const dir = dirname(process.cwd());
const env = process.env;
const phase = env.SAMMY_DEMO_PHASE;
const socket = join(dir, ".s.PGSQL.5432");
const database = `postgresql://demo_owner@localhost:5432/sammy_demo?host=${encodeURIComponent(dir)}`;
if (
  env.SAMMY_LOCAL_DEMO !== "1" ||
  !["build", "setup", "seed", "serve"].includes(phase) ||
  !/^sammy-demo-[A-Za-z0-9]{6}$/.test(basename(dir)) ||
  lstatSync(dir).mode & 0o077 ||
  process.cwd() !== join(dir, "web") ||
  env.HOME !== dir ||
  env.OPENAI_API_KEY ||
  env.DO_INFERENCE_API_KEY !== (phase === "serve" ? "local-demo-only" : undefined) ||
  env.DATABASE_URL !== (phase === "setup" ? database : undefined) ||
  (phase !== "build" &&
    (env.PGHOST !== dir ||
      env.PGPORT !== "5432" ||
      env.PGDATABASE !== "sammy_demo" ||
      env.PGUSER !== (phase === "setup" ? "demo_owner" : "demo_web") ||
      env.BETTER_AUTH_URL !== `http://127.0.0.1:${env.PORT}` ||
      // Require the socket itself. With ordinary numeric socket stats in
      // this preload, Node 22.13 can lose pnpm symlinks during ESM imports.
      !lstatSync(socket, { bigint: true }).isSocket()))
) {
  throw new Error("Use pnpm demo to create a disposable household.");
}

// This covers direct HTTP(S), TLS and WebSocket clients as well as accidental
// fetch bypasses. Only the private database and Next's own HTTP origin are needed.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  const path = typeof target === "string" ? target : target?.path;
  const postgres = phase !== "build" && path === socket;
  const next = phase === "serve" && !path && target?.host === "127.0.0.1" && String(target.port) === env.PORT;
  if (!postgres && !next) throw new Error("The local demo blocked a network connection.");
  return connect.apply(this, args);
};

const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (phase === "serve" && url.origin === env.BETTER_AUTH_URL) {
    return localFetch(input, { ...init, redirect: "manual" });
  }
  if (
    phase !== "serve" ||
    url.href !== "https://inference.do-ai.run/v1/chat/completions" ||
    init.method !== "POST" ||
    new Headers(init.headers).get("authorization") !== "Bearer local-demo-only"
  ) {
    throw new Error("The local demo blocked an external request.");
  }

  // The real dispatcher, streaming decoder and family reviews all run. Only
  // their provider responses are simulated. This is never a safety decision.
  if (!JSON.parse(String(init.body)).stream) {
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }] });
  }
  const event = (content, finish_reason = null) =>
    Buffer.from("data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\n\n");
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(event('{"kind":"say","text":"Ice floats because water expands as it freezes. '));
      },
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        init.signal?.throwIfAborted();
        controller.enqueue(event('That makes ice less dense than liquid water."}', "stop"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

Object.defineProperty(globalThis, Symbol.for("sammy.localDemo"), { value: true });
