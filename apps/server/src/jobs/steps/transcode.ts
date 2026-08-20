/**
 * Pipeline step 2 — transcoding.
 *
 * PHASE 1 STATUS: deliberate pass-through stub.
 *
 * The signature, types and error contract here are real and final; only the body
 * is a placeholder. Phase 2 replaces the body without any caller changing, which
 * is why this exists as a step at all rather than being added later.
 *
 * Phase 2 implementation notes (decided, not yet built):
 *   - `fluent-ffmpeg` + `ffmpeg-static`, so no system ffmpeg is required — the
 *     free-tier hosts we target do not have one, and this machine does not either.
 *   - Normalise to H.264 High / AAC in an MP4 container with `+faststart`, which
 *     all three platforms accept without re-encoding on their side.
 *   - Target 1080x1920 (9:16), pad rather than crop so nothing is cut off.
 *   - Stream to a temp file and clean up in a `finally` — a 512MB dyno cannot
 *     hold a video in memory.
 *   - Transcoding is CPU-bound and will block the event loop for the whole job;
 *     keep WORKER_CONCURRENCY low, or move this step to its own process.
 */

import { createLogger } from "../../utils/logger.js";
import type { ValidatedMedia } from "./validate.js";

const log = createLogger("jobs:transcode");

export interface TranscodeInput {
  readonly media: ValidatedMedia;
  readonly postId: string;
}

export interface TranscodeOutput {
  /** Key of the media to publish. Equals the source key when not transcoded. */
  readonly objectKey: string;
  readonly contentType: string;
  readonly contentLength: number;
  /**
   * Whether a re-encode actually happened.
   *
   * Always `false` in Phase 1. Callers should treat it as information only and
   * must not branch on it — the publish path has to work either way.
   */
  readonly transcoded: boolean;
}

/**
 * Normalises a video into a platform-safe encoding.
 *
 * Phase 1: returns the source unchanged. It does not throw, because the source
 * has already been validated and there is nothing here that can fail yet.
 */
export function transcodeMedia(input: TranscodeInput): Promise<TranscodeOutput> {
  const { media, postId } = input;

  // TODO(phase-2): replace with the ffmpeg pipeline described in the file header.
  log.debug(
    { postId, objectKey: media.objectKey },
    "Transcode step is a Phase 1 pass-through; publishing the source media unchanged",
  );

  return Promise.resolve({
    objectKey: media.objectKey,
    contentType: media.contentType,
    contentLength: media.contentLength,
    transcoded: false,
  });
}
