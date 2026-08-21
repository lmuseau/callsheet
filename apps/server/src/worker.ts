/**
 * Worker entrypoint.
 *
 * Runs as its own process (`pnpm dev:worker`, or a separate free-tier service in
 * production). Keeping it out of the API process means an API redeploy cannot
 * kill a publish that is halfway through talking to TikTok.
 */

// Must be first: populates process.env before ./config/env.js is evaluated.
import "dotenv/config";

import { env } from "./config/env.js";
import { closeDatabase } from "./db/index.js";
import { closePostWorker, startPostWorker } from "./jobs/postQueue.js";
import {
  closeTokenRefresh,
  registerTokenRefreshSchedule,
  startTokenRefreshWorker,
} from "./jobs/tokenRefreshJob.js";
import { closeStorageClient } from "./services/storage.js";
import { toError } from "./utils/errors.js";
import { logger } from "./utils/logger.js";

const worker = startPostWorker();

// Credentials expire whether or not anyone is publishing, so the refresh worker
// runs alongside the publish worker rather than as a separate deployment.
startTokenRefreshWorker();
await registerTokenRefreshSchedule();

logger.info(
  { concurrency: env.WORKER_CONCURRENCY, env: env.NODE_ENV },
  "Worker process started",
);

let shuttingDown = false;

/**
 * Graceful drain.
 *
 * `worker.close()` stops accepting new jobs and waits for in-flight ones to
 * finish. Without it, a deploy mid-publish leaves a job locked until the lock
 * expires and another worker retries it — which can double-post.
 *
 * Give the host enough shutdown grace to let this complete (Fly: `kill_timeout`,
 * Render/Railway: default 30s+).
 */
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, "Draining worker — waiting for in-flight jobs");

  try {
    await closePostWorker();
    await closeTokenRefresh();
    // After the worker, not before: a job still finishing needs the database to
    // record its delivery outcome.
    await closeDatabase();
    closeStorageClient();
    logger.info("Worker drained cleanly");
    process.exit(0);
  } catch (error) {
    logger.error({ err: toError(error) }, "Error while draining worker");
    process.exit(1);
  }
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));

process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: toError(reason) }, "Unhandled promise rejection in worker");
  process.exit(1);
});

export { worker };
