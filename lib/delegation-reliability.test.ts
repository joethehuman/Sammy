import assert from "node:assert/strict";
import test from "node:test";
import { db } from "./db";
import { rateLimitDelayMs, rateLimitResetMs, rateLimitSnapshot, retryAfterMs } from "./inference-retry";
import { IncompleteManagedReply, ManagedReply } from "./managed-provider";
import { processWorkspaceJob } from "./workspace-worker";
import { projectDeadlineMinutes } from "./workspace-queue";

test("429 waits follow Retry-After, then the soonest DigitalOcean reset, then capped backoff", (t) => {
  t.mock.method(Math, "random", () => 0);
  const now = 1_000_000_000_000;
  assert.equal(retryAfterMs(new Headers({ "retry-after": "7" }), now), 7000);
  const resets = new Headers({
    "x-ratelimit-reset-requests": String(now / 1000 + 30),
    "x-ratelimit-reset-tokens": String(now / 1000 + 4),
  });
  assert.equal(rateLimitResetMs(resets, now), 4000);
  // A reset already in the past still waits at least one second.
  assert.equal(
    rateLimitResetMs(new Headers({ "x-ratelimit-reset-tokens": String(now / 1000 - 5) }), now),
    1000,
  );
  // Zero is ambiguous after a rejection and falls back to exponential backoff.
  assert.equal(rateLimitResetMs(new Headers({ "x-ratelimit-reset-requests": "0" }), now), undefined);
  assert.equal(
    rateLimitDelayMs(
      new Headers({ "retry-after": "2", "x-ratelimit-reset-tokens": String(now / 1000 + 9) }),
      0,
      now,
    ),
    2250,
  );
  assert.equal(rateLimitDelayMs(resets, 0, now), 4250);
  assert.equal(rateLimitDelayMs(new Headers(), 2, now), 2250);
  assert.equal(rateLimitDelayMs(new Headers(), 12, now), 60_000);
  assert.deepEqual(
    rateLimitSnapshot(
      new Headers({
        "x-ratelimit-remaining-tokens": "1200",
        "x-ratelimit-limit-requests": "120",
        "x-other": "1",
      }),
    ),
    { "x-ratelimit-remaining-tokens": "1200", "x-ratelimit-limit-requests": "120" },
  );
});

const frame = (i: number, type: string, data: Record<string, unknown> = {}) => ({
  event_id: i.toString().padStart(26, "0"),
  session_id: "session",
  run_id: "run",
  type,
  data,
});

test("a project run that ends on a tool call completes with empty text", () => {
  const run = (allowEmptyText: boolean) => {
    const reply = new ManagedReply("session", "run", "deepseek-v4-pro-0813");
    reply.allowEmptyText = allowEmptyText;
    reply.accept(frame(1, "run.started"));
    reply.accept(frame(2, "run.usage_recorded", { model_id: "deepseek-v4-pro-0813" }));
    reply.accept(frame(3, "run.tool_call_started"));
    return reply.accept(frame(4, "run.completed", { total_tokens_in: 10, total_tokens_out: 2 }));
  };
  assert.equal(run(true), true);
  assert.throws(() => run(false), IncompleteManagedReply);
  // The replay readers keep the same rule.
  const reply = new ManagedReply("session", "run", "deepseek-v4-pro-0813");
  reply.allowEmptyText = true;
  assert.equal(reply.replayFromStart().allowEmptyText, true);
  assert.equal(reply.checkpoint().allowEmptyText, true);
});

test("project deadlines default to 45 minutes and accept a bounded override", (t) => {
  t.after(() => {
    delete process.env.SAMMY_PROJECT_DEADLINE_MINUTES;
  });
  delete process.env.SAMMY_PROJECT_DEADLINE_MINUTES;
  assert.deepEqual(projectDeadlineMinutes(), { delegated: 45, direct: 30 });
  process.env.SAMMY_PROJECT_DEADLINE_MINUTES = "90";
  assert.deepEqual(projectDeadlineMinutes(), { delegated: 90, direct: 60 });
  process.env.SAMMY_PROJECT_DEADLINE_MINUTES = "1";
  assert.deepEqual(projectDeadlineMinutes(), { delegated: 45, direct: 30 });
});

test("a worker claims with a row lease and stops writing once another worker owns the job", async (t) => {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      if (sql.includes(" AS restricted")) return { rows: [{ restricted: true }], rowCount: 1 };
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: true }], rowCount: 1 };
      if (sql.includes("SELECT turn_id,profile_id"))
        return {
          rows: [
            {
              turn_id: "11111111-1111-4111-8111-111111111111",
              profile_id: "22222222-2222-4222-8222-222222222222",
              config_id: null,
              computer_requested: false,
              phase: "cleanup",
              attempts: 1,
              continuation: null,
            },
          ],
          rowCount: 1,
        };
      // Another worker took the job after this lease expired.
      if (sql.includes("SET phase='cleanup'")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  t.mock.method(db, "connect", async () => client);
  assert.equal(await processWorkspaceJob(), true);
  const claimSql = queries.find((q) => q.sql.includes("SELECT turn_id,profile_id"))!.sql;
  assert.match(claimSql, /lease_until IS NULL OR lease_until<now\(\)/);
  const claim = queries.find((q) => q.sql.includes("lease_token=$2,lease_until"))!;
  assert.match(String(claim.values?.[1]), /^[0-9a-f-]{36}$/);
  assert.ok(
    !queries.some((q) => q.sql.includes("pg_try_advisory_lock") || q.sql.includes("pg_advisory_unlock")),
  );
  assert.ok(
    !queries.some((q) => q.sql.startsWith("DELETE FROM workspace_jobs")),
    "a lost lease must not delete the job",
  );
  assert.ok(!queries.some((q) => q.sql.includes("status='failed'")), "a lost lease must not fail the turn");
});
