import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

if (process.argv[2] === "--probe") {
  // Install inert transports before the guard. Even a broken guard cannot
  // send a packet or contact a model from this test.
  let sockets = 0,
    requests = 0;
  Socket.prototype.connect = function () {
    sockets++;
    return this;
  };
  globalThis.fetch = async (_input, options) => {
    requests++;
    assert.equal(options.redirect, "manual");
    return new Response("loopback");
  };
  await import("./guard.cjs");

  const socket = new Socket();
  socket.connect({ path: join(process.env.PGHOST, ".s.PGSQL.5432") });
  socket.connect({ host: "127.0.0.1", port: 31123 });
  for (const target of [
    { host: "127.0.0.1", port: 5432 },
    { host: "localhost", port: 31123 },
    { path: "/tmp/other" },
    { host: "example.invalid", port: 443 },
  ])
    assert.throws(() => socket.connect(target), /blocked/);
  assert.equal(sockets, 2);

  const provider = "https://inference.do-ai.run/v1/chat/completions";
  await assert.rejects(fetch("https://example.invalid"), /blocked/);
  await assert.rejects(
    fetch(provider, { method: "POST", headers: { authorization: "Bearer unexpected" } }),
    /blocked/,
  );
  const fixture = await fetch(provider, {
    method: "POST",
    headers: { authorization: "Bearer local-demo-only" },
    body: "{}",
  });
  assert.equal((await fixture.json()).choices[0].message.content, "ALLOW");
  assert.equal(await (await fetch(process.env.BETTER_AUTH_URL)).text(), "loopback");
  assert.equal(requests, 1);
} else {
  test("demo preload restricts the database, credentials, origin and outbound transports", async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "sammy-demo-"));
    const listener = createServer();
    try {
      const cwd = join(dir, "web");
      mkdirSync(cwd);
      await new Promise((resolve, reject) => {
        listener.on("error", reject).listen(join(dir, ".s.PGSQL.5432"), resolve);
      });
      const settings = {
        HOME: dir,
        SAMMY_LOCAL_DEMO: "1",
        SAMMY_DEMO_PHASE: "serve",
        DO_INFERENCE_API_KEY: "local-demo-only",
        PGUSER: "demo_web",
        PGHOST: dir,
        PGDATABASE: "sammy_demo",
        PGPORT: "5432",
        BETTER_AUTH_URL: "http://127.0.0.1:31123",
        PORT: "31123",
      };
      function run(changes = {}) {
        return spawnSync(process.execPath, [import.meta.filename, "--probe"], {
          cwd,
          env: { ...settings, ...changes },
          encoding: "utf8",
          timeout: 5000,
        });
      }
      const valid = run();
      assert.equal(valid.status, 0, valid.stderr);
      for (const change of [
        { DO_INFERENCE_API_KEY: "unexpected" },
        { OPENAI_API_KEY: "unexpected" },
        { DATABASE_URL: "postgresql://example.invalid/sample" },
        { PGUSER: "demo_owner" },
        { PGHOST: "127.0.0.1" },
        { PGDATABASE: "postgres" },
        { PGPORT: "5433" },
        { BETTER_AUTH_URL: "https://example.invalid" },
        { HOME: cwd },
        { SAMMY_LOCAL_DEMO: "0" },
        { SAMMY_DEMO_PHASE: "unexpected" },
      ]) {
        const refused = run(change);
        assert.equal(refused.status, 1, Object.keys(change)[0]);
        assert.match(refused.stderr, /Use pnpm demo/);
      }
      // Like a pnpm installation, the linked package can import a dependency
      // visible only in its real directory. Preload before any static imports.
      const modules = join(dir, "packages");
      const linked = join(modules, "linked");
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(modules, "local.mjs"), "export const ready = true;");
      writeFileSync(join(linked, "index.mjs"), 'export { ready } from "../local.mjs";');
      mkdirSync(join(cwd, "node_modules"));
      symlinkSync(linked, join(cwd, "node_modules/linked"), "dir");
      writeFileSync(
        join(cwd, "probe.mjs"),
        'import { ready } from "linked/index.mjs"; if (!ready) process.exit(1);',
      );
      const linkedImport = spawnSync(
        process.execPath,
        ["--require", join(import.meta.dirname, "guard.cjs"), "probe.mjs"],
        {
          cwd,
          env: settings,
          encoding: "utf8",
          timeout: 5000,
        },
      );
      assert.equal(linkedImport.status, 0, linkedImport.stderr);

      const socket = join(dir, ".s.PGSQL.5432");
      const alternate = join(dir, "other.sock");
      renameSync(socket, alternate);
      symlinkSync(alternate, socket);
      assert.match(run().stderr, /Use pnpm demo/);
      unlinkSync(socket);
      renameSync(alternate, socket);
      chmodSync(dir, 0o755);
      assert.match(run().stderr, /Use pnpm demo/);
    } finally {
      if (listener.listening) await new Promise((resolve) => listener.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
