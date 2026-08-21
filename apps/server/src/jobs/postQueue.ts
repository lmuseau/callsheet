/**
 * Publish queue — the scheduling engine.
 *
 * A scheduled post is a BullMQ job with a `delay`, so "publish at 6pm Thursday"
 * is durable in Redis rather than living in a `setTimeout` that a redeploy would
 * silently drop.
 *
 * Design decisions worth knowing before changing anything here:
 *
 *   - ONE JOB PER PLATFORM, not one job per post. A post going to all three
 *     platforms enqueues three jobs. If TikTok rate-limits us, TikTok alone
 *     retries; Instagram is not re-published as a side effect. This is the
 *     single most important shape in the file.
 *
 *   - DETERMINISTIC JOB IDS (`post:<postId>:<platform>`) make enqueueing
 *     idempotent. A double-clicked "Schedule" button, or a retried API call,
 *     cannot produce two posts — BullMQ drops the duplicate id.
 *
 *   - ERRORS ARE CLASSIFIED, not just thrown. Retrying a revoked token five
 *     times with exponential backoff wastes an hour and tells the user nothing.
 *     `PermanentPostError` becomes BullMQ's `UnrecoverableError` and fails now.
 *
 * BullMQ v6 notes: `ioredis` is an optional peer dependency and must be
 * installed explicitly, and `Queue#client` / `Worker#blockingClient` no longer
 * exist (use `getBackend()`). Legacy repeatable jobs were removed in v6; we use
 * delayed jobs, which are unaffected.
 */

import { Queue, UnrecoverableError, Worker, type Job, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

import { env } from "../config/env.js";
import {
  ensureDelivery,
  markDeliveryFailed,
  markDeliveryProcessing,
  markDeliveryPublished,
} from "../services/deliveryRepository.js";
import { PermanentPostError, isAppError, toError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";
import { dispatchToPlatform, isPlatform, type DispatchResult, type Platform } from "./steps/dispatch.js";
import { transcodeMedia } from "./steps/transcode.js";
import { validateMedia } from "./steps/validate.js";

const log = createLogger("jobs:postQueue");

export const POST_QUEUE_NAME = "post-publish";

/** The only job name this queue handles. Named for clarity in the BullMQ UI. */
export const PUBLISH_JOB_NAME = "publish-post";

/* -------------------------------------------------------------------------- */
/* Payloads                                                                   */
/* -------------------------------------------------------------------------- */

export interface PostJobData {
  readonly postId: string;
  readonly userId: string;
  /** Exactly one platform per job — see the file header. */
  readonly platform: Platform;
  /** Which connected account to publish as. */
  readonly socialAccountId: string;
  /** R2 key of the uploaded source video. */
  readonly mediaObjectKey: string;
  readonly caption: string;
  /** Intended publish time, ISO-8601. Drives the job's delay. */
  readonly scheduledAt: string;
}

export interface PostJobResult {
  readonly platform: Platform;
  readonly platformPostId: string;
  readonly publishedAt: string;
  /** Whether the media was re-encoded. Always false in Phase 1. */
  readonly transcoded: boolean;
}

export type PostJob = Job<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME>;

/** Progress checkpoints, so the UI can show a real status instead of a spinner. */
export const PostJobProgress = {
  Queued: 0,
  Validated: 25,
  Transcoded: 60,
  Dispatched: 100,
} as const;

/* -------------------------------------------------------------------------- */
/* Redis connections                                                          */
/* -------------------------------------------------------------------------- */

type ConnectionRole = "producer" | "worker";

/**
 * Producers and workers need different failure behaviour, so they get separate
 * clients rather than sharing one.
 */
function createRedisConnection(role: ConnectionRole): Redis {
  // Upstash's free tier closes idle connections; let ioredis reconnect rather
  // than surfacing a dead socket to BullMQ.
  const retryStrategy = (attempt: number): number => Math.min(attempt * 200, 5_000);

  // Built as two literals rather than one annotated object: under
  // `exactOptionalPropertyTypes`, a value widened to ioredis' `RedisOptions`
  // is not assignable back to the constructor's parameter type.
  const connection =
    role === "worker"
      ? new Redis(env.REDIS_URL, {
          retryStrategy,
          // Mandatory for workers. BullMQ's blocking commands (BRPOPLPUSH) sit
          // idle for long stretches; a retry limit makes them throw, and BullMQ
          // throws at construction if this is not null.
          maxRetriesPerRequest: null,
        })
      : new Redis(env.REDIS_URL, {
          retryStrategy,
          // A producer runs inside an HTTP request. Fail fast so the request
          // returns an error instead of hanging on a dead Redis.
          maxRetriesPerRequest: 2,
          enableOfflineQueue: false,
        });

  connection.on("error", (error: Error) => {
    log.error({ role, err: error }, "Redis connection error");
  });

  return connection;
}

let producerConnection: Redis | undefined;
let workerConnection: Redis | undefined;

/* -------------------------------------------------------------------------- */
/* Queue (producer side)                                                      */
/* -------------------------------------------------------------------------- */

const defaultJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 15_000 },

  // Bounded retention is not housekeeping — Upstash's free tier is capped on
  // both storage and commands, and an unbounded completed set will exhaust it.
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 604_800 },
};

let queueInstance: Queue<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME> | undefined;

/** Lazily constructed so importing this module never opens a socket. */
export function getPostQueue(): Queue<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME> {
  if (queueInstance === undefined) {
    producerConnection ??= createRedisConnection("producer");
    queueInstance = new Queue<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME>(
      POST_QUEUE_NAME,
      { connection: producerConnection, defaultJobOptions },
    );
  }
  return queueInstance;
}

/** Deterministic id — the mechanism that makes enqueueing idempotent. */
export function buildJobId(postId: string, platform: Platform): string {
  return `post:${postId}:${platform}`;
}

/**
 * Schedules a post for publication.
 *
 * A `scheduledAt` in the past enqueues immediately rather than erroring — that
 * is the correct behaviour for a worker restarting after downtime and finding
 * overdue work.
 *
 * @returns The enqueued job.
 */
export async function schedulePost(data: PostJobData): Promise<PostJob> {
  if (!isPlatform(data.platform)) {
    throw new PermanentPostError(`Unknown platform "${String(data.platform)}"`, {
      context: { postId: data.postId },
    });
  }

  const scheduledTime = Date.parse(data.scheduledAt);

  if (Number.isNaN(scheduledTime)) {
    throw new PermanentPostError(`scheduledAt is not a valid ISO-8601 date: "${data.scheduledAt}"`, {
      context: { postId: data.postId },
    });
  }

  const delay = Math.max(0, scheduledTime - Date.now());

  const job = await getPostQueue().add(PUBLISH_JOB_NAME, data, {
    jobId: buildJobId(data.postId, data.platform),
    delay,
  });

  log.info(
    { postId: data.postId, platform: data.platform, jobId: job.id, delayMs: delay },
    "Scheduled post",
  );

  return job;
}

/**
 * Schedules the same post across several platforms.
 *
 * Uses `Promise.allSettled` so one platform failing to enqueue does not silently
 * discard the others; the caller decides what a partial success means.
 */
export async function schedulePostForPlatforms(
  base: Omit<PostJobData, "platform" | "socialAccountId">,
  targets: readonly { platform: Platform; socialAccountId: string }[],
): Promise<PromiseSettledResult<PostJob>[]> {
  return Promise.allSettled(
    targets.map((target) =>
      schedulePost({ ...base, platform: target.platform, socialAccountId: target.socialAccountId }),
    ),
  );
}

/** Cancels a scheduled post that has not started processing. */
export async function cancelScheduledPost(postId: string, platform: Platform): Promise<boolean> {
  const job = await getPostQueue().getJob(buildJobId(postId, platform));
  if (job === undefined) return false;

  await job.remove();
  log.info({ postId, platform }, "Cancelled scheduled post");
  return true;
}

/* -------------------------------------------------------------------------- */
/* Processor                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The three-step publish pipeline.
 *
 * Exported separately from the Worker so it can be unit-tested with a fake job.
 */
export async function processPostJob(job: PostJob): Promise<PostJobResult> {
  const { postId, userId, platform, socialAccountId, mediaObjectKey, caption } = job.data;
  const jobLog = log.child({ postId, platform, jobId: job.id, attempt: job.attemptsMade + 1 });

  jobLog.info("Processing publish job");

  // The durable record of this delivery, independent of Redis. Idempotent, so a
  // retry re-uses the same row and keeps its accumulated attempt history.
  const delivery = await ensureDelivery({ postId, socialAccountId, platform });

  if (delivery.status === "published") {
    // Already done on an earlier attempt whose acknowledgement was lost. Publish
    // again and the user gets a duplicate post, so return the recorded result.
    jobLog.warn(
      { deliveryId: delivery.id, platformPostId: delivery.platformPostId },
      "Delivery already published — returning recorded result without re-publishing",
    );

    return {
      platform,
      platformPostId: delivery.platformPostId ?? "",
      publishedAt: (delivery.publishedAt ?? new Date()).toISOString(),
      transcoded: false,
    };
  }

  const attempts = await markDeliveryProcessing(delivery.id);

  try {
    // Step 1 — validate.
    await job.updateProgress(PostJobProgress.Queued);
    const media = await validateMedia({ objectKey: mediaObjectKey, postId });
    await job.updateProgress(PostJobProgress.Validated);
    await job.log(`Validated media (${String(media.contentLength)} bytes, ${media.contentType})`);

    // Step 2 — transcode (Phase 1 stub: pass-through).
    const transcoded = await transcodeMedia({ media, postId });
    await job.updateProgress(PostJobProgress.Transcoded);
    await job.log(transcoded.transcoded ? "Transcoded media" : "Transcode skipped (Phase 1 stub)");

    // Step 3 — resolve credentials and dispatch.
    const result: DispatchResult = await dispatchToPlatform({
      postId,
      userId,
      platform,
      socialAccountId,
      caption,
      media: transcoded,
    });

    await markDeliveryPublished(delivery.id, result.platformPostId);

    await job.updateProgress(PostJobProgress.Dispatched);
    await job.log(`Published to ${platform} as ${result.platformPostId}`);
    jobLog.info({ platformPostId: result.platformPostId, attempts }, "Publish job completed");

    return {
      platform: result.platform,
      platformPostId: result.platformPostId,
      publishedAt: result.publishedAt,
      transcoded: transcoded.transcoded,
    };
  } catch (cause) {
    const error = toError(cause);

    // Only the message, never the stack: this column is operator- and
    // potentially user-facing, and a stack can carry paths and argument values.
    await markDeliveryFailed(delivery.id, error.message);

    throw error;
  }
}

/**
 * Wraps the pipeline and converts permanent failures into BullMQ's
 * `UnrecoverableError`, which skips all remaining attempts.
 *
 * Anything not explicitly classified stays retryable. That default is
 * intentional: an unrecognised error is more often a transient network fault
 * than a permanent one, and a wrong retry is cheaper than a wrong give-up.
 */
async function runWithErrorClassification(job: PostJob): Promise<PostJobResult> {
  try {
    return await processPostJob(job);
  } catch (cause) {
    const error = toError(cause);

    if (isAppError(error) && !error.retryable && error.statusCode < 500) {
      log.warn(
        { postId: job.data.postId, platform: job.data.platform, err: error.toJSON() },
        "Permanent failure — not retrying",
      );
      throw new UnrecoverableError(error.message);
    }

    log.warn(
      { postId: job.data.postId, platform: job.data.platform, attempt: job.attemptsMade + 1, err: error },
      "Publish attempt failed — will retry",
    );
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Worker (consumer side)                                                     */
/* -------------------------------------------------------------------------- */

let workerInstance: Worker<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME> | undefined;

/**
 * Starts the worker. Call from the worker entrypoint only — the API process
 * must not process jobs, or a redeploy of the API kills in-flight publishes.
 */
export function startPostWorker(): Worker<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME> {
  if (workerInstance !== undefined) return workerInstance;

  workerConnection ??= createRedisConnection("worker");

  const worker = new Worker<PostJobData, PostJobResult, typeof PUBLISH_JOB_NAME>(
    POST_QUEUE_NAME,
    runWithErrorClassification,
    {
      connection: workerConnection,
      concurrency: env.WORKER_CONCURRENCY,

      // Video work outlasts the 30s default. If a job exceeds this without
      // renewing, BullMQ assumes the worker died and hands the job to another —
      // which would double-post. Raise this before raising concurrency.
      lockDuration: 120_000,
      stalledInterval: 30_000,
      maxStalledCount: 2,

      // Stay inside Upstash's free command budget: the three platforms cap us
      // far below this anyway, so a tight limiter costs nothing.
      limiter: { max: 10, duration: 1_000 },
    },
  );

  worker.on("completed", (job, result) => {
    log.info(
      { jobId: job.id, postId: job.data.postId, platform: result.platform },
      "Job completed",
    );
  });

  worker.on("failed", (job, error) => {
    const attemptsMade = job?.attemptsMade ?? 0;
    const attemptsAllowed = job?.opts.attempts ?? defaultJobOptions.attempts ?? 1;

    log.error(
      {
        jobId: job?.id,
        postId: job?.data.postId,
        platform: job?.data.platform,
        attemptsMade,
        exhausted: attemptsMade >= attemptsAllowed,
        err: error,
      },
      "Job failed",
    );
  });

  worker.on("error", (error) => {
    // Worker-level errors are infrastructure (Redis, lock renewal), not job logic.
    log.error({ err: error }, "Worker error");
  });

  worker.on("stalled", (jobId) => {
    log.warn({ jobId }, "Job stalled — lock expired before completion");
  });

  log.info({ queue: POST_QUEUE_NAME, concurrency: env.WORKER_CONCURRENCY }, "Post worker started");

  workerInstance = worker;
  return worker;
}

/* -------------------------------------------------------------------------- */
/* Shutdown                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Closes the worker, waiting for in-flight jobs to finish.
 *
 * This is what stops a deploy from stranding a half-published post. Call it on
 * SIGTERM and give the platform enough grace time to let it finish.
 */
export async function closePostWorker(): Promise<void> {
  if (workerInstance !== undefined) {
    await workerInstance.close();
    workerInstance = undefined;
  }
  if (workerConnection !== undefined) {
    await workerConnection.quit();
    workerConnection = undefined;
  }
}

export async function closePostQueue(): Promise<void> {
  if (queueInstance !== undefined) {
    await queueInstance.close();
    queueInstance = undefined;
  }
  if (producerConnection !== undefined) {
    await producerConnection.quit();
    producerConnection = undefined;
  }
}

/**
 * Resolves once the connection is usable, or `false` on timeout.
 *
 * Needed because the producer runs with `enableOfflineQueue: false`: a command
 * issued before the socket is up throws immediately rather than being buffered.
 * On a cold start the first readiness probe would otherwise always report a
 * healthy Redis as unreachable.
 */
function waitUntilReady(connection: Redis, timeoutMs: number): Promise<boolean> {
  if (connection.status === "ready") return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    const settle = (value: boolean): void => {
      clearTimeout(timer);
      connection.removeListener("ready", onReady);
      connection.removeListener("error", onError);
      resolve(value);
    };

    const onReady = (): void => {
      settle(true);
    };
    const onError = (): void => {
      settle(false);
    };
    const timer = setTimeout(() => {
      settle(false);
    }, timeoutMs);

    connection.once("ready", onReady);
    connection.once("error", onError);
  });
}

/** Readiness probe for `/readyz`. */
export async function pingRedis(timeoutMs = 2_000): Promise<boolean> {
  try {
    producerConnection ??= createRedisConnection("producer");

    if (!(await waitUntilReady(producerConnection, timeoutMs))) {
      log.warn("Redis not ready within probe timeout");
      return false;
    }

    return (await producerConnection.ping()) === "PONG";
  } catch (error) {
    log.error({ err: toError(error) }, "Redis ping failed");
    return false;
  }
}

export type { Platform };
