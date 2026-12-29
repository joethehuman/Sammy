import { startCallTitleWorker } from "./call-title-worker";
import { startMemoryWorker } from "./memory-worker";
import { db } from "./db";
import { startWorkerLoop } from "./worker-loop";
import { startGoogleActionCleanup, startGoogleApprovalWorker } from "./google-workspace";
import { startManagedCleanup } from "./managed-harness";
import { startWorkspaceWorker } from "./workspace-worker";
import { startProfileCleanup } from "./profile-cleanup";
import { startBillingWorker } from "./household-billing";
import { startFamilyMediaWorker } from "./family-media";

// Durable queues that tolerate another process. Browser turns stay with the
// web process because the chat stream wakes on its in-process completion.
export function startBackgroundWorkers(): Array<() => void | Promise<void>> {
  return [
    startWorkerLoop(
      async () => {
        await db.query("SELECT public.sammy_expire_reply_reviews()");
      },
      3_600_000,
      "Reply review cleanup deferred",
    ),
    startWorkerLoop(
      async () => {
        await db.query("SELECT public.sammy_expire_device_calls()");
      },
      30_000,
      "Device call cleanup deferred",
    ),
    startCallTitleWorker(),
    startMemoryWorker(),
    startManagedCleanup(),
    startWorkspaceWorker(),
    startProfileCleanup(),
    startFamilyMediaWorker(),
    startBillingWorker(),
    startGoogleActionCleanup(),
    startGoogleApprovalWorker(),
  ];
}

// Set SAMMY_WEB_WORKERS=off on the web service when a separate worker
// component runs `pnpm worker`, so deploys of the web app leave projects alone.
export function webRunsBackgroundWorkers() {
  return process.env.SAMMY_WEB_WORKERS !== "off";
}
