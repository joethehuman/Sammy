import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { startWorkerLoop } from "./worker-loop";

test("stopping the loop prevents future work and waits for the active operation", async () => {
  let runs = 0;
  let complete!: () => void;
  let running!: AbortSignal;
  const stop = startWorkerLoop(
    (signal) => {
      runs++;
      running = signal;
      return new Promise<void>((resolve) => {
        complete = resolve;
      });
    },
    1,
    "Unexpected fixture error",
  );

  let stopped = false;
  const drained = stop().then(() => {
    stopped = true;
  });
  assert.equal(running.aborted, true);
  await wait(10);
  assert.equal(stopped, false);

  complete();
  await drained;
  await wait(10);
  assert.equal(runs, 1);
});
