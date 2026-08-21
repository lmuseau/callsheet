/**
 * Delivery bookkeeping.
 *
 * `post_deliveries` is the durable record of what actually reached each
 * platform. The queue knows whether a *job* ran; this table knows whether a
 * *post* published, and survives Redis being flushed.
 *
 * The unique index on `(post_id, platform)` is the storage-level twin of the
 * queue's deterministic `post:<postId>:<platform>` job id. Two independent
 * mechanisms have to fail before the same video reaches a platform twice.
 */

import { and, eq, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { postDeliveries, type DeliveryStatus, type PlatformName } from "../db/schema.js";
import { PermanentPostError, toError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("services:deliveryRepository");

/** Postgres error code for a foreign key violation. */
const FK_VIOLATION = "23503";

/** `error_message` is for operators, not for storing a stack trace. */
const MAX_ERROR_MESSAGE_LENGTH = 500;

export interface EnsureDeliveryInput {
  readonly postId: string;
  readonly socialAccountId: string;
  readonly platform: PlatformName;
}

export interface DeliveryRecord {
  readonly id: string;
  readonly postId: string;
  readonly platform: PlatformName;
  readonly status: DeliveryStatus;
  readonly attempts: number;
  readonly platformPostId: string | null;
  readonly publishedAt: Date | null;
}

const deliveryColumns = {
  id: postDeliveries.id,
  postId: postDeliveries.postId,
  platform: postDeliveries.platform,
  status: postDeliveries.status,
  attempts: postDeliveries.attempts,
  platformPostId: postDeliveries.platformPostId,
  publishedAt: postDeliveries.publishedAt,
} as const;

/**
 * Walks the cause chain looking for a Postgres FK violation.
 *
 * Drizzle wraps driver errors in its own error type, so the pg `code` sits on a
 * nested `cause` rather than the error we catch. Checking only the top level
 * silently misses every violation — which is exactly what a naive
 * `(cause as {code}).code === "23503"` does.
 */
function isForeignKeyViolation(cause: unknown): boolean {
  let current: unknown = cause;

  for (let depth = 0; current != null && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === FK_VIOLATION) return true;
    current = (current as { cause?: unknown }).cause;
  }

  return false;
}

/**
 * Creates the delivery row for a (post, platform) pair, or returns the existing
 * one untouched.
 *
 * Safe to call on every job attempt: a retry re-uses the same row and so keeps
 * its accumulated attempt count and history.
 *
 * @throws {PermanentPostError} If the post or account no longer exists — a
 *   foreign key violation here is a deleted parent row, which no amount of
 *   retrying will bring back.
 */
export async function ensureDelivery(input: EnsureDeliveryInput): Promise<DeliveryRecord> {
  try {
    const rows = await db
      .insert(postDeliveries)
      .values({
        postId: input.postId,
        socialAccountId: input.socialAccountId,
        platform: input.platform,
        status: "queued",
      })
      // A no-op update rather than doNothing: doNothing returns no row on
      // conflict, which would force a second round trip to read it back.
      .onConflictDoUpdate({
        target: [postDeliveries.postId, postDeliveries.platform],
        set: { updatedAt: new Date() },
      })
      .returning(deliveryColumns);

    const row = rows[0];

    if (row === undefined) {
      throw new PermanentPostError("Failed to create delivery record", {
        context: { postId: input.postId, platform: input.platform },
      });
    }

    return row;
  } catch (cause) {
    if (isForeignKeyViolation(cause)) {
      throw new PermanentPostError(
        "The scheduled post or connected account no longer exists.",
        {
          cause,
          context: { postId: input.postId, socialAccountId: input.socialAccountId },
        },
      );
    }
    throw toError(cause);
  }
}

/**
 * Marks a delivery as in-flight and counts the attempt.
 *
 * The increment is done in SQL (`attempts + 1`) rather than read-modify-write:
 * with concurrency > 1 the read-modify-write version loses counts, and the
 * attempt count is what tells an operator whether something is flapping.
 */
export async function markDeliveryProcessing(deliveryId: string): Promise<number> {
  const rows = await db
    .update(postDeliveries)
    .set({
      status: "processing",
      attempts: sql`${postDeliveries.attempts} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(postDeliveries.id, deliveryId))
    .returning({ attempts: postDeliveries.attempts });

  return rows[0]?.attempts ?? 0;
}

/** Records a successful publish. Clears any error from a previous attempt. */
export async function markDeliveryPublished(
  deliveryId: string,
  platformPostId: string,
): Promise<void> {
  await db
    .update(postDeliveries)
    .set({
      status: "published",
      platformPostId,
      publishedAt: new Date(),
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(postDeliveries.id, deliveryId));

  log.info({ deliveryId, platformPostId }, "Delivery published");
}

/**
 * Records a failure.
 *
 * Takes a message, not an Error, so the caller has to decide what is safe to
 * persist. Stacks and tokens must never land in this column — it is read by
 * humans and may be surfaced in the UI.
 */
export async function markDeliveryFailed(
  deliveryId: string,
  errorMessage: string,
): Promise<void> {
  await db
    .update(postDeliveries)
    .set({
      status: "failed",
      errorMessage: errorMessage.slice(0, MAX_ERROR_MESSAGE_LENGTH),
      updatedAt: new Date(),
    })
    .where(eq(postDeliveries.id, deliveryId));

  log.warn({ deliveryId }, "Delivery failed");
}

/** Reads one delivery by (post, platform). */
export async function findDelivery(
  postId: string,
  platform: PlatformName,
): Promise<DeliveryRecord | null> {
  const rows = await db
    .select(deliveryColumns)
    .from(postDeliveries)
    .where(and(eq(postDeliveries.postId, postId), eq(postDeliveries.platform, platform)))
    .limit(1);

  return rows[0] ?? null;
}

/** All deliveries for a post, for a status view. */
export async function listDeliveriesForPost(postId: string): Promise<DeliveryRecord[]> {
  return db.select(deliveryColumns).from(postDeliveries).where(eq(postDeliveries.postId, postId));
}
