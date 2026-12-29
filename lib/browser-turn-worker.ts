import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { directTurnScope } from "./agent-binding";
import { BrowserTurnDetached, BrowserTurnExecution } from "./browser-turn-state";
import { db, transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { runFamilyModelTurn } from "./family-model-turn";
import { turnSettled } from "./turn-preview";

type Job = { turn_id: string; profile_id: string };
// Version 4 was admitted as read-only. Version 5 handles every new message
// conversationally, including interruptions and project follow-ups.
export const workerVersion = 5;
const workerSignal = Symbol.for("sammy.browser-turn-worker-wake");
const shared = globalThis as typeof globalThis & { [workerSignal]?: () => void };

export async function enqueueBrowserTurn(client: PoolClient, profileId: string, turnId: string) {
  await client.query(
    "INSERT INTO browser_turn_jobs(turn_id,profile_id,asset_tools,saved_followup,worker_version) VALUES($1,$2,true,true,$3)",
    [turnId, profileId, workerVersion],
  );
}

export function wakeBrowserTurnWorker() {
  shared[workerSignal]?.();
}

export function startBrowserTurnWorker() {
  const shutdown = new AbortController();
  const active = new Map<string, Promise<void>>();
  let scan: Promise<void> | undefined;
  let again = false;

  async function run({ turn_id: id, profile_id: profileId }: Job) {
    const lease = await db.connect();
    const detached = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, detached.signal]);
    const lost = () => detached.abort(new BrowserTurnDetached());
    let acquired = false;
    let discardLease = false;
    let claim: string | undefined;
    let monitor: NodeJS.Timeout | undefined;
    lease.on("error", lost);
    try {
      signal.throwIfAborted();
      const {
        rows: [lock],
      } = await lease.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1,738242)) AS acquired",
        [id],
      );
      acquired = lock.acquired;
      if (!acquired) return false;
      const token = randomUUID();
      const claimed = await transaction(async (client) => {
        await setProfileScope(client, profileId);
        // Serialize replacement claims with the profile lock used by all turn effects.
        await client.query("SELECT id FROM profiles WHERE id=$1 FOR UPDATE", [profileId]);
        signal.throwIfAborted();
        const result = await client.query(
          `UPDATE browser_turn_jobs SET claim_token=$2,worker_version=greatest(worker_version,3),asset_tools=true,saved_followup=true,due=clock_timestamp()+interval '4 seconds'
          WHERE turn_id=$1 AND worker_version<=$3 AND due<=clock_timestamp()`,
          [id, token, workerVersion],
        );
        return Boolean(result.rowCount);
      });
      if (!claimed) return false;
      claim = token;
      const scope = { id, profileId, sessionId: directTurnScope(profileId), browserClaim: token };
      const heartbeat = () => {
        void transaction(async (client) => {
          await setProfileScope(client, profileId);
          return (
            (
              await client.query(
                `UPDATE browser_turn_jobs SET due=clock_timestamp()+interval '4 seconds'
            WHERE turn_id=$1 AND claim_token=$2`,
                [id, token],
              )
            ).rowCount === 1
          );
        })
          .then((owned) => {
            if (!owned) lost();
          })
          .catch(lost)
          .finally(() => {
            if (!signal.aborted && monitor !== undefined) monitor = setTimeout(heartbeat, 1000);
          });
      };
      monitor = setTimeout(heartbeat, 1000);
      await runFamilyModelTurn(scope, undefined, new BrowserTurnExecution(scope, signal));
      if (signal.aborted) return;
      await transaction(async (client) => {
        await setProfileScope(client, profileId);
        await client.query(
          `UPDATE turns SET status='failed' WHERE id=$1 AND status IN ('pending','running')
          AND deadline<=clock_timestamp() AND EXISTS (SELECT 1 FROM browser_turn_jobs WHERE turn_id=$1 AND claim_token=$2)`,
          [id, token],
        );
      });
      turnSettled.emit(id);
    } catch (error) {
      if (!signal.aborted && !(error instanceof BrowserTurnDetached)) throw error;
    } finally {
      if (monitor) clearTimeout(monitor);
      monitor = undefined;
      if (claim && !detached.signal.aborted) {
        await transaction(async (client) => {
          await setProfileScope(client, profileId);
          await client.query(
            `UPDATE browser_turn_jobs SET claim_token=NULL,due=clock_timestamp()+make_interval(secs=>$3)
            WHERE turn_id=$1 AND claim_token=$2`,
            [id, claim, shutdown.signal.aborted ? 0 : 1],
          );
        }).catch(() => {});
      }
      try {
        if (acquired && !detached.signal.aborted)
          await lease.query("SELECT pg_advisory_unlock(hashtextextended($1,738242))", [id]);
      } catch {
        discardLease = true;
      }
      lease.off("error", lost);
      lease.release(discardLease || detached.signal.aborted);
    }
    return Boolean(claim);
  }

  async function poll() {
    if (shutdown.signal.aborted || active.size >= 2) return;
    const candidates = await transaction(async (client) => {
      await setProfileScope(client, "");
      return (
        await client.query<Job>("SELECT turn_id,profile_id FROM public.sammy_due_browser_turns($1::integer)", [
          workerVersion,
        ])
      ).rows;
    });
    for (const job of candidates) {
      if (shutdown.signal.aborted || active.size >= 2) return;
      if (active.has(job.turn_id)) continue;
      // Only refill a released claim. An advisory lock held elsewhere
      // should wait for the next periodic check instead of spinning.
      const task = run(job)
        .catch(() => console.warn("Browser turn dispatch unavailable"))
        .then((claimed) => {
          active.delete(job.turn_id);
          if (claimed) wake();
        });
      active.set(job.turn_id, task);
    }
  }

  const wake = () => {
    if (shutdown.signal.aborted || active.size >= 2) return;
    if (scan) {
      again = true;
      return;
    }
    scan = poll()
      .catch(() => console.warn("Browser turn queue unavailable"))
      .finally(() => {
        scan = undefined;
        if (again) {
          again = false;
          wake();
        }
      });
  };
  shared[workerSignal] = wake;
  const timer = setInterval(wake, 500);
  wake();
  return {
    async stop() {
      clearInterval(timer);
      if (shared[workerSignal] === wake) delete shared[workerSignal];
      shutdown.abort(new BrowserTurnDetached());
      await scan;
      await Promise.all(active.values());
    },
  };
}
