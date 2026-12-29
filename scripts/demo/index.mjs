import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dockerRelay } from "./relay.mjs";

function usage(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log("Use Node 22.13+ within 22.x, pnpm 11.25.0 and PostgreSQL 15+ server tools.");
  console.log("Run pnpm install --frozen-lockfile, then pnpm demo in a private terminal.");
  console.log("Use pnpm demo:check for unattended verification. See docs/start/demo.md for Docker options.");
  console.log(
    "For a browser check, see docs/development/browser.md and run pnpm demo:browser [chromium|webkit].",
  );
  process.exit(0);
}
const browserName = process.argv[2] === "--browser" ? (process.argv[3] ?? "chromium") : null;
const check = browserName !== null || process.argv[2] === "--check";
const docker = process.argv[2] === "--docker";
const terminal = process.stdout.isTTY ? process.stdout : process.stderr.isTTY ? process.stderr : undefined;
if (browserName !== null) {
  if (process.argv.length > 4 || !["chromium", "webkit"].includes(browserName))
    usage("Use pnpm demo:browser [chromium|webkit].");
} else if (process.argv.length !== (check || docker ? 3 : 2)) usage("Use pnpm demo or pnpm demo:check.");
if (docker && !(process.stdin.isTTY && process.stdout.isTTY)) {
  usage("Run the interactive Docker demo in a private terminal. For unattended checks use the demo service.");
}
if (process.platform === "win32" || process.getuid() === 0) {
  usage("Use a regular macOS or Linux account without sudo. On Windows use WSL with Linux PostgreSQL.");
}
const [major, minor] = process.versions.node.split(".").map(Number);
if (major !== 22 || minor < 13) usage("Use Node 22.13 or newer within 22.x. See docs/start/prerequisites.md.");
if (!check && !terminal)
  usage("Open a terminal for private demo logins or run pnpm demo:check without credentials.");

let relay;
if (docker) {
  try {
    relay = dockerRelay();
  } catch (error) {
    usage(error.message);
  }
}

// Never source .env files or forward shell credentials, PG defaults or proxy settings.
const root = fileURLToPath(new URL("../..", import.meta.url));
for (const dependency of [
  "next/dist/bin/next",
  "tsx/package.json",
  "pg/package.json",
  "better-auth/package.json",
]) {
  if (!existsSync(join(root, "node_modules", dependency))) {
    usage("Dependencies missing. Run pnpm install --frozen-lockfile in the repository root, then retry.");
  }
}

// Resolve the optional browser from the developer’s cache before isolating
// HOME. Browser profiles, downloads and server files stay in the demo.
const browserCheck = browserName ? (await import("./browser.mjs")).prepareBrowser(browserName) : null;
process.umask(0o077);
let dir;
try {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "sammy-demo-"));
} catch {
  usage(
    "Cannot create a private temporary directory. Check available disk space and try TMPDIR=/tmp pnpm demo.",
  );
}
const web = join(dir, "web");
const env = {
  PATH: process.env.PATH,
  HOME: dir,
  TMPDIR: dir,
  CI: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  NODE_ENV: "production",
  SAMMY_LOCAL_DEMO: "1",
  LANG: "C",
};
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);

let database,
  server,
  job,
  stopping = false;
const reviews = new Set();
const random = () => randomBytes(18).toString("base64url");

function start(command, args, settings = {}, kind = "task") {
  if (stopping) throw new Error("Demo stopped.");
  // Keep the build workers in one process group for interrupted builds.
  // Let PostgreSQL's own parent coordinate shutdown of its backends.
  const group = kind === "build";
  const child = spawn(command, args, {
    cwd: web,
    env: { ...env, ...settings },
    detached: group,
    stdio: kind === "web" ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => {
    child.on("error", (error) => resolve(error.code || "error"));
    child.on("close", (code, signal) => resolve(signal ?? code));
  });

  // Keep build diagnostics in memory only. Never forward account, database
  // or web logs. The web process reports just the review outcomes below.
  if (kind === "build") {
    let log = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        log = (log + chunk).slice(-5000);
      });
    }
    closed.then((code) => {
      if (code && !stopping) console.error(log);
    });
  } else {
    child.stderr.resume();
    if (kind !== "web") child.stdout.resume();
  }
  return { child, closed, group };
}

function stop(task, signal = "SIGTERM") {
  if (!task) return;
  if (task.stopping) return task.stopping;
  const { child, closed, group } = task;
  function send(name) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (!group) return child.kill(name);
    try {
      process.kill(-child.pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  send(signal);
  const force = setTimeout(() => send("SIGKILL"), 15_000);
  task.stopping = closed.finally(() => clearTimeout(force));
  return task.stopping;
}

async function run(args, phase, settings = {}) {
  job = start(
    process.execPath,
    ["--require", "./scripts/demo/guard.cjs", ...args],
    { SAMMY_DEMO_PHASE: phase, ...settings },
    phase,
  );
  const code = await job.closed;
  job = undefined;
  if (code !== 0)
    throw new Error(`Demo ${phase} failed (${code}). See docs/start/demo.md for troubleshooting.`);
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  if (check) {
    console.error("Demo check interrupted before completion.");
    process.exitCode = 1;
  }
  relay?.close();
  void stop(job);
  void stop(server);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(signal, shutdown);

function stage() {
  // Next loads env files from the project root during prepare and build. Give it
  // a clean project for both, including its own .next cache and tsconfig.
  for (const path of [
    "app",
    "agent",
    "components",
    "lib",
    "server",
    "public",
    "db",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "next.config.ts",
    "postcss.config.mjs",
    "infra/runtime-grants.sql",
    "infra/settings-grants.sql",
    "infra/workspace-router.json",
    "workspace/game-studio/upstream.json",
    "workspace/game-studio/vendor.json",
    "scripts/migrations.ts",
    "scripts/setup.ts",
    "scripts/owner-secret.ts",
    "scripts/demo",
  ]) {
    cpSync(join(root, path), join(web, path), {
      recursive: true,
      filter: (file) =>
        !basename(file).startsWith(".") &&
        !/\.(?:pem|key)$|\.test\./.test(basename(file)) &&
        !lstatSync(file).isSymbolicLink(),
    });
  }
  symlinkSync(join(root, "node_modules"), join(web, "node_modules"), "dir");
}

function postgresCommands() {
  const probe = (command, ...args) =>
    spawnSync(command, args, { cwd: dir, env, encoding: "utf8", timeout: 5000 });
  const version = (command) => Number(probe(command, "--version").stdout?.match(/PostgreSQL\) (\d+)/)?.[1]);
  const bindir = probe("pg_config", "--bindir").stdout?.trim();
  for (const path of ["", ...(bindir ? [bindir] : [])]) {
    const postgres = join(path, "postgres"),
      initdb = join(path, "initdb");
    const major = version(postgres);
    if (major >= 15 && version(initdb) === major) return { postgres, initdb };
  }
  throw new Error(
    "Need postgres and initdb from the same PostgreSQL 15+ installation. " +
      "Put the server bin directory or pg_config on PATH. See docs/start/prerequisites.md.",
  );
}

async function createDatabase({ initdb, postgres }) {
  const data = join(dir, "data");
  const init = spawnSync(
    initdb,
    [
      "-D",
      data,
      "-U",
      "demo_admin",
      "--auth-local=trust",
      "--auth-host=reject",
      "--locale=C",
      "-E",
      "UTF8",
      "--no-sync",
    ],
    { env, cwd: dir, encoding: "utf8" },
  );
  if (init.status !== 0)
    throw new Error(init.stderr || "Cannot initialize PostgreSQL. Check disk space and permissions.");

  // A private 0700 directory and no TCP listener. Never inspect or reuse a system cluster.
  database = start(postgres, ["-D", data, "-k", dir, "-h", "", "-p", "5432"], {}, "database");
  const { Client } = await import("pg");
  for (let attempt = 0; attempt < 100 && !stopping; attempt++) {
    if (database.child.exitCode !== null || !database.child.pid) break;
    const admin = new Client({
      user: "demo_admin",
      host: dir,
      database: "postgres",
      port: 5432,
      connectionTimeoutMillis: 1000,
    });
    try {
      await admin.connect();
    } catch {
      await admin.end();
      await delay(100);
      continue;
    }
    try {
      await admin.query("CREATE ROLE demo_owner LOGIN");
      await admin.query("CREATE ROLE demo_web LOGIN");
      await admin.query("CREATE DATABASE sammy_demo OWNER demo_owner");
      return;
    } finally {
      await admin.end();
    }
  }
  throw new Error(
    "Temporary PostgreSQL failed to start. Check disk space, permissions and your PostgreSQL installation.",
  );
}

async function localPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.on("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return String(port);
}

async function listen(config) {
  server = start(
    process.execPath,
    ["--require", "./scripts/demo/guard.cjs", "--import", "tsx", "server/start.ts"],
    {
      ...config,
      SAMMY_DEMO_PHASE: "serve",
      DO_INFERENCE_API_KEY: "local-demo-only",
      SAMMY_WEB_WORKERS: "off",
      FAMILY_VOICE_ENABLED: "0",
      DEVICE_PAIRING_ENABLED: "0",
    },
    "web",
  );
  const { child, closed } = server;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.startsWith('{"source":"sammy_family_review"')) return;
    const { surface, outcome, reason } = JSON.parse(line);
    if (outcome === "allowed" && reason === "provider_verdict") reviews.add(surface);
    if (!check) console.log(`Simulated review (${surface}): ${outcome}`);
  });
  const listening = new Promise((resolve) =>
    child.on("message", (message) => {
      if (message === "sammy-demo-listening") resolve(true);
    }),
  );
  if (!(await Promise.race([listening, closed.then(() => false), delay(60_000, false, { ref: false })]))) {
    throw new Error(
      "Demo web server did not start. Retry to use a new port. Check docs/start/demo.md if this persists.",
    );
  }
  const ready = await fetch(config.BETTER_AUTH_URL + "/api/ready", {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (ready.status !== 200) throw new Error("Temporary database failed its restricted runtime check.");
}

async function demo() {
  // Reserve room for the 104-byte macOS Unix socket path and its terminator.
  if (Buffer.byteLength(join(dir, ".s.PGSQL.5432")) > 103) {
    throw new Error(
      "The PostgreSQL socket path is too long. Try TMPDIR=/tmp pnpm " + (check ? "demo:check" : "demo") + ".",
    );
  }
  const commands = postgresCommands();
  console.log("1/3  Building a temporary web app. The first build can take a minute.");
  stage();
  // webpack allows installed dependencies to live outside the staged source tree.
  await run(["node_modules/next/dist/bin/next", "build", "--webpack"], "build");
  console.log("2/3  Creating a private PostgreSQL cluster and fictional household.");
  await createDatabase(commands);

  const port = relay?.port ?? (await localPort());
  const url = `http://127.0.0.1:${port}`;
  const config = {
    PORT: port,
    BETTER_AUTH_URL: url,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    PGHOST: dir,
    PGDATABASE: "sammy_demo",
    PGUSER: "demo_web",
    PGPORT: "5432",
  };
  const credentials = { OWNER_PASSWORD: random(), RIVER_PASSWORD: random(), SKY_PASSWORD: random() };
  const owner = {
    ...config,
    PGUSER: "demo_owner",
    OWNER_EMAIL: "owner@example.test",
    OWNER_PASSWORD: credentials.OWNER_PASSWORD,
    DATABASE_URL: `postgresql://demo_owner@localhost:5432/sammy_demo?host=${encodeURIComponent(dir)}`,
    RUNTIME_DB_ROLE: "demo_web",
  };
  const setup = () => run(["--experimental-strip-types", "scripts/setup.ts"], "setup", owner);
  await setup();
  if (check) await setup();
  await run(["--import", "tsx", "scripts/demo/seed.ts"], "seed", { ...config, ...credentials });
  console.log("3/3  Starting on loopback and checking the restricted login.");
  await listen(config);

  if (browserCheck) {
    await browserCheck(url, credentials);
    return;
  }
  if (check) {
    const { checkDemo } = await import("./check.mjs");
    await checkDemo({
      url,
      credentials,
      reviews,
      dir,
      restart: async () => {
        await stop(server);
        await listen(config);
      },
    });
    return;
  }
  if (stopping) return;
  if (relay) {
    await relay.listen();
    if (stopping) return;
    terminal.write(
      "Use a private window on this computer. Keep this terminal and these temporary passwords private.\n",
    );
  }
  terminal.write(`
Local demo · ${url}/sign-in

Owner    owner@example.test    ${credentials.OWNER_PASSWORD}
Member   river                 ${credentials.RIVER_PASSWORD}
Member   sky                   ${credentials.SKY_PASSWORD}

Try “Why does ice float?” Replies and safety reviews are simulated.
Use fictional details only. Press Ctrl+C to erase this temporary household.
`);
  const result = await (relay ? Promise.race([server.closed, relay.failed]) : server.closed);
  if (!stopping && result instanceof Error) throw new Error("The Docker demo relay stopped unexpectedly.");
  if (!stopping) throw new Error("Demo server stopped unexpectedly.");
}

try {
  await demo();
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  relay?.close();
  await stop(job);
  await stop(server);
  await stop(database, "SIGINT");
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    console.log("Temporary demo removed.");
  } catch {
    console.error("Could not remove the temporary demo. See docs/start/demo.md before cleaning up", dir);
    process.exitCode = 1;
  }
}
