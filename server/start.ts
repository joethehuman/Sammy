import "./validate-settings";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import next from "next";
import { drainSammyDevices, upgradeSammyDevice } from "./sammy-device";

import { webOrigin } from "../lib/web-origin";
import { databaseConfigured, db } from "../lib/db";
import { startBackgroundWorkers, webRunsBackgroundWorkers } from "../lib/background-workers";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { drainHttpStreams } from "../lib/http-streams";
import { createReadiness } from "./readiness";

const port = Number(process.env.PORT || 3000);
const dev = process.argv.includes("--dev");
const demo = process.env.SAMMY_LOCAL_DEMO === "1";
if (demo && (dev || Reflect.get(globalThis, Symbol.for("sammy.localDemo")) !== true)) {
  throw new Error("Start the local demo with pnpm demo.");
}
const bindHost = demo ? "127.0.0.1" : process.env.SAMMY_BIND_HOST?.trim() || "127.0.0.1";
if (
  bindHost !== "127.0.0.1" &&
  (bindHost !== "0.0.0.0" || webOrigin(process.env.BETTER_AUTH_URL)?.protocol !== "https:")
) {
  throw new Error("Use SAMMY_BIND_HOST=127.0.0.1 locally or 0.0.0.0 behind HTTPS ingress.");
}
// Match next start's local self-fetch origin. App Platform terminates external TLS
// before forwarding to this HTTP server, including Server Action redirects.
process.env.__NEXT_PRIVATE_ORIGIN = new URL(`http://127.0.0.1:${port}`).origin;
// Next installs its own upgrade listener on first HTTP request. Give it a
// dedicated event target so the live device socket has exactly one owner.
const nextHttpServer = createServer();
const app = next({ dev, port, httpServer: nextHttpServer });
await app.prepare();
const stopWorkers: Array<() => void | Promise<void>> = [];
const handle = app.getRequestHandler();
const readiness = createReadiness();
let draining = false;
let workerStartTimer: NodeJS.Timeout | undefined;
async function startWorkersWhenReady() {
  if (!(await readiness.check()) || draining || stopWorkers.length) return;
  clearInterval(workerStartTimer);
  const browserWorker = startBrowserTurnWorker();
  stopWorkers.push(...(webRunsBackgroundWorkers() ? startBackgroundWorkers() : []), () => browserWorker.stop());
}
const upgrades = new Set<Duplex>();
const http = createServer((req, res) => {
  if (demo) {
    if (req.headers.host !== `127.0.0.1:${port}`) {
      res.writeHead(421).end();
      return;
    }
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
  }
  if (req.url?.split("?", 1)[0] === "/api/ready" && (req.method === "GET" || req.method === "HEAD")) {
    void readiness.respond(res, req.method);
  } else if (draining) {
    res.writeHead(503, { connection: "close", "retry-after": "1" });
    res.end();
  } else {
    void handle(req, res);
  }
});
http.on("upgrade", (req, socket, head) => {
  if (draining || demo) {
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\nRetry-After: 1\r\n\r\n",
    );
    return;
  }
  upgrades.add(socket);
  socket.once("close", () => upgrades.delete(socket));
  if (req.url === "/api/voice/device") void upgradeSammyDevice(req, socket, head).catch(() => socket.destroy());
  else if (!nextHttpServer.emit("upgrade", req, socket, head)) socket.destroy();
});

async function drain() {
  if (draining) return;
  draining = true;
  drainHttpStreams();
  clearInterval(workerStartTimer);
  const deadline = setTimeout(() => {
    // Project leases expire on their own. The replacement can adopt durable receipts.
    http.closeAllConnections();
    for (const socket of upgrades) socket.destroy();
    console.warn("Sammy shutdown reached its 10-second deadline.");
    process.exit(1);
  }, 10_000);
  const drainedHttp = new Promise<void>((resolve, reject) =>
    http.close((error) => (error ? reject(error) : resolve())),
  );
  const stopped = await Promise.allSettled([
    readiness.close(),
    drainedHttp,
    drainSammyDevices(),
    ...stopWorkers.map(async (stop) => stop()),
  ]);
  const closed = await Promise.allSettled([app.close(), db.end()]);
  clearTimeout(deadline);
  const failed = [...stopped, ...closed].some((result) => result.status === "rejected");
  if (failed) console.warn("Sammy shutdown could not close every resource.");
  process.exit(failed ? 1 : 0);
}

process.on("SIGINT", () => void drain());
process.on("SIGTERM", () => void drain());
http.listen({ port, host: bindHost }, () => {
  if (demo) process.send?.("sammy-demo-listening");
  else {
    const origin = webOrigin(process.env.BETTER_AUTH_URL);
    if (origin?.protocol === "http:" && Number(origin.port || 80) === port) {
      console.info(`Sammy is listening at ${origin.origin}/sign-in`);
    }
  }
  if (databaseConfigured()) {
    workerStartTimer = setInterval(() => void startWorkersWhenReady(), 2_000);
    workerStartTimer.unref();
    void startWorkersWhenReady();
  }
  const revision = process.env.SAMMY_BUILD_REVISION;
  if (revision && /^[0-9a-f]{7,64}$/i.test(revision)) {
    console.info(JSON.stringify({ source: "sammy", event: "listening", revision }));
  }
});
