/**
 * Pipeline step 1 — media validation.
 *
 * Runs at publish time, not upload time, and that gap is the point: a video
 * scheduled three weeks ago may since have been deleted, replaced, or never
 * finished uploading at all. Checking here means we fail with a clear reason
 * instead of handing a platform API a broken URL and reading its error.
 */

import { getObjectMetadata } from "../../services/storage.js";
import { env } from "../../config/env.js";
import { PermanentPostError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("jobs:validate");

/** Content types a platform will accept from us. */
const PUBLISHABLE_CONTENT_TYPES = new Set(["video/mp4", "video/quicktime"]);

export interface ValidateMediaInput {
  readonly objectKey: string;
  readonly postId: string;
}

export interface ValidatedMedia {
  readonly objectKey: string;
  readonly contentType: string;
  readonly contentLength: number;
}

/**
 * Confirms the uploaded object exists and is publishable.
 *
 * Every failure here is permanent by construction — a missing or malformed
 * object will still be missing or malformed on the fifth retry.
 *
 * @throws {PermanentPostError}
 */
export async function validateMedia(input: ValidateMediaInput): Promise<ValidatedMedia> {
  const { objectKey, postId } = input;

  const metadata = await getObjectMetadata(objectKey);

  if (metadata === null) {
    throw new PermanentPostError(
      "The video for this post no longer exists in storage. It may have been deleted, or the upload never completed.",
      { context: { postId, objectKey } },
    );
  }

  if (metadata.contentLength <= 0) {
    throw new PermanentPostError("The uploaded video is empty (0 bytes).", {
      context: { postId, objectKey },
    });
  }

  if (metadata.contentLength > env.MAX_UPLOAD_BYTES) {
    throw new PermanentPostError(
      `The uploaded video is ${String(metadata.contentLength)} bytes, over the ${String(env.MAX_UPLOAD_BYTES)} byte limit.`,
      { context: { postId, objectKey, contentLength: metadata.contentLength } },
    );
  }

  const contentType = metadata.contentType ?? "application/octet-stream";

  if (!PUBLISHABLE_CONTENT_TYPES.has(contentType)) {
    throw new PermanentPostError(`The uploaded file is not a supported video (${contentType}).`, {
      context: { postId, objectKey, contentType },
    });
  }

  log.debug({ postId, objectKey, contentLength: metadata.contentLength }, "Media validated");

  return {
    objectKey,
    contentType,
    contentLength: metadata.contentLength,
  };
}
