import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { Pool } from "pg";
import { createReadiness } from "./readiness";

function response() {
  let status = 0;
  let body: string | undefined;
  return {
    outgoing: {
      writeHead(code: number) {
        status = code;
      },
      end(value?: string) {
        body = value;
      },
    } as unknown as ServerResponse,
    result: () => ({ status, body }),
  };
}

test("readiness reports only probe results and skips missing configuration", async (t) => {
  const pool = new Pool();
  let configured = false;
  let ready = false;
  const query = t.mock.method(pool, "query", async () => {
    if (!ready) throw new Error("Private connection detail");
    return { rows: [{ ready }] };
  });
  const readiness = createReadiness(pool, () => configured);
  t.after(() => readiness.close());
  const unconfigured = response();
  await readiness.respond(unconfigured.outgoing, "GET");
  assert.deepEqual(unconfigured.result(), { status: 503, body: '{"status":"unavailable"}' });
  assert.equal(query.mock.callCount(), 0);

  configured = true;
  const failed = response();
  await readiness.respond(failed.outgoing, "GET");
  assert.deepEqual(failed.result(), { status: 503, body: '{"status":"unavailable"}' });

  ready = true;
  const head = response();
  await readiness.respond(head.outgoing, "HEAD");
  assert.deepEqual(head.result(), { status: 200, body: undefined });
});

test("concurrent readiness checks share a probe and stop during shutdown", async (t) => {
  const pool = new Pool();
  let complete!: (result: { rows: Array<{ ready: boolean }> }) => void;
  const query = t.mock.method(
    pool,
    "query",
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const readiness = createReadiness(pool, () => true);
  const first = response();
  const second = response();
  const responses = Promise.all([
    readiness.respond(first.outgoing, "GET"),
    readiness.respond(second.outgoing, "GET"),
  ]);
  assert.equal(query.mock.callCount(), 1);
  await readiness.close();
  complete({ rows: [{ ready: true }] });
  await responses;
  assert.equal(first.result().status, 503);
  assert.equal(second.result().status, 503);
});
