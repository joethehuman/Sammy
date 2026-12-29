import "./validate-settings";
import { createServer } from "node:http";
import { databaseConfigured, db } from "../lib/db";
import { startBackgroundWorkers } from "../lib/background-workers";
import { createReadiness } from "./readiness";

// Background queues in their own App Platform worker component. Web deploys no
// longer interrupt projects, and long provider waits never share the web
// process's event loop with voice and chat.
if (!databaseConfigured()) throw new Error("The worker needs DATABASE_URL.");
const readiness = createReadiness();
const stopWorkers: Array<() => void | Promise<void>> = [];
let draining = false;
let startTimer: NodeJS.Timeout | undefined;

async function startWhenReady() {
  if (!(await readiness.check()) || draining || stopWorkers.length) return;
  clearInterval(startTimer);
  stopWorkers.push(...startBackgroundWorkers());
  const revision = process.env.SAMMY_BUILD_REVISION;
  console.info(
    JSON.stringify({
      source: "sammy",
      event: "worker_started",
      ...(revision && /^[0-9a-f]{7,64}$/i.test(revision) && { revision }),
    }),
  );
}

// Optional local readiness port for `curl`; App Platform workers have no ingress.
const port = Number(process.env.WORKER_HEALTH_PORT || 0);
const health = port
  ? createServer((req, res) => {
      if (req.url?.split("?", 1)[0] === "/api/ready")
        void readiness.respond(res, req.method === "HEAD" ? "HEAD" : "GET");
      else {
        res.writeHead(404);
        res.end();
      }
    }).listen(port, "127.0.0.1")
  : undefined;

async function drain() {
  if (draining) return;
  draining = true;
  clearInterval(startTimer);
  // A running project keeps its Harness run. Its lease expires and the next
  // worker reattaches with the saved cursor.
  const deadline = setTimeout(() => {
    console.warn("Sammy worker shutdown reached its 10-second deadline.");
    process.exit(1);
  }, 10_000);
  const stopped = await Promise.allSettled([
    readiness.close(),
    ...stopWorkers.map(async (stop) => stop()),
    new Promise<void>((resolve) => (health ? health.close(() => resolve()) : resolve())),
  ]);
  const closed = await Promise.allSettled([db.end()]);
  clearTimeout(deadline);
  process.exit([...stopped, ...closed].some((result) => result.status === "rejected") ? 1 : 0);
}

process.on("SIGINT", () => void drain());
process.on("SIGTERM", () => void drain());
startTimer = setInterval(() => void startWhenReady(), 2_000);
void startWhenReady();
