/**
 * Media asset persistence.
 *
 * A row is created when the presigned URL is issued, before any bytes exist —
 * so `pending_upload` is the normal starting state, not an error. Without this
 * record an upload that the browser abandons leaves an object in R2 that nothing
 * references and no cleanup job can find.
 */

import { eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { mediaAssets, type MediaAsset, type MediaAssetStatus } from "../db/schema.js";
import { NotFoundError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("services:mediaRepository");

export interface CreateMediaAssetInput {
  readonly userId: string;
  readonly objectKey: string;
  readonly contentType: string;
  readonly fileSizeBytes: number;
}

export async function createMediaAsset(input: CreateMediaAssetInput): Promise<MediaAsset> {
  const rows = await db
    .insert(mediaAssets)
    .values({
      userId: input.userId,
      objectKey: input.objectKey,
      contentType: input.contentType,
      fileSizeBytes: input.fileSizeBytes,
      status: "pending_upload",
    })
    .returning();

  const row = rows[0];

  if (row === undefined) {
    throw new NotFoundError("Failed to create media asset", {
      context: { objectKey: input.objectKey },
    });
  }

  log.info({ mediaAssetId: row.id, objectKey: row.objectKey }, "Created media asset");
  return row;
}

/** Moves an asset between states once the upload is confirmed (or gives up). */
export async function setMediaAssetStatus(
  mediaAssetId: string,
  status: MediaAssetStatus,
): Promise<void> {
  await db.update(mediaAssets).set({ status }).where(eq(mediaAssets.id, mediaAssetId));
  log.info({ mediaAssetId, status }, "Updated media asset status");
}

export async function findMediaAssetByObjectKey(objectKey: string): Promise<MediaAsset | null> {
  const rows = await db
    .select()
    .from(mediaAssets)
    .where(eq(mediaAssets.objectKey, objectKey))
    .limit(1);

  return rows[0] ?? null;
}
