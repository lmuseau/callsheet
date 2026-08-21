/**
 * Pipeline step 3 — platform dispatch.
 *
 * PHASE 3 STATUS: Instagram and Facebook are implemented in
 * services/dispatchers/. TikTok remains stubbed — it needs a verified media
 * domain (see services/dispatchers/index.ts). This module owns the shared
 * contract and the pre-flight checks; the per-platform HTTP lives in the
 * drivers.
 *
 * All three platforms follow the same shape — hand them a URL, poll for the
 * result — so they share one `PlatformDispatcher` interface. The differences
 * that matter for Phase 2 are noted per dispatcher.
 */

import { getDecryptedAccountTokens } from "../../services/accountRepository.js";
import { dispatchers } from "../../services/dispatchers/index.js";
import { generatePresignedDownloadUrl } from "../../services/storage.js";
import { PermanentPostError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import type { TranscodeOutput } from "./transcode.js";

const log = createLogger("jobs:dispatch");

export const PLATFORMS = ["tiktok", "instagram", "facebook"] as const;

export type Platform = (typeof PLATFORMS)[number];

export function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

export interface DispatchInput {
  readonly postId: string;
  readonly userId: string;
  readonly platform: Platform;
  /** Which connected account to publish as. Selects the token to decrypt. */
  readonly socialAccountId: string;
  readonly media: TranscodeOutput;
  readonly caption: string;
  /**
   * Short-lived URL the platform will fetch the video from.
   *
   * Presigned rather than public so the bucket can stay private. Treat as a
   * credential — it must not be logged.
   */
  readonly mediaUrl: string;
  /**
   * Decrypted OAuth access token for `socialAccountId`.
   *
   * Plaintext, and alive only for the duration of this call. It must never be
   * logged, persisted, attached to an error, or written to a delivery row.
   */
  readonly accessToken: string;
  /** The platform's own id for the account being published to. */
  readonly platformAccountId: string;
}

export interface DispatchResult {
  readonly platform: Platform;
  /** The platform's own id for the created post. Stored for deep-linking. */
  readonly platformPostId: string;
  readonly publishedAt: string;
}

// The dispatcher function type lives with the registry in
// services/dispatchers/index.ts, which is what implements it.

export interface DispatchStepInput {
  readonly postId: string;
  readonly userId: string;
  readonly platform: Platform;
  readonly socialAccountId: string;
  readonly caption: string;
  readonly media: TranscodeOutput;
}

/**
 * Presigns the media and hands off to the platform dispatcher.
 *
 * The download URL is minted here, once, immediately before use. Its lifetime
 * (1 hour) covers the platform's fetch and any retry inside a single attempt,
 * without leaving a long-lived readable URL lying around.
 *
 */
export async function dispatchToPlatform(input: DispatchStepInput): Promise<DispatchResult> {
  const { platform, postId } = input;

  // Decrypted at the point of use, not when the job was enqueued: a scheduled
  // post may sit in Redis for weeks, and a plaintext token should not sit there
  // with it.
  const credentials = await getDecryptedAccountTokens(input.socialAccountId);

  if (credentials.platform !== platform) {
    // The job and the account disagree about the platform. Publishing anyway
    // would post to the wrong network with the wrong token.
    throw new PermanentPostError(
      `Account ${input.socialAccountId} is a ${credentials.platform} account, but this delivery targets ${platform}.`,
      { context: { postId, platform, accountPlatform: credentials.platform } },
    );
  }

  if (credentials.isExpired) {
    // No refresh flow exists yet (Phase 2.5). Retrying a dead token for an hour
    // of exponential backoff helps nobody — fail now with an actionable message.
    throw new PermanentPostError(
      `The ${platform} connection has expired and needs to be reconnected.`,
      { context: { postId, platform, socialAccountId: input.socialAccountId } },
    );
  }

  const { downloadUrl } = await generatePresignedDownloadUrl(input.media.objectKey, 3600);

  // Note what is absent: no mediaUrl (a working read credential) and no
  // accessToken. Both are deliberately omitted from every log line in this file.
  log.info({ postId, platform, objectKey: input.media.objectKey }, "Dispatching to platform");

  const dispatch = dispatchers[platform];

  return dispatch({
    postId: input.postId,
    userId: input.userId,
    platform: input.platform,
    socialAccountId: input.socialAccountId,
    media: input.media,
    caption: input.caption,
    mediaUrl: downloadUrl,
    accessToken: credentials.accessToken,
    platformAccountId: credentials.platformAccountId,
  });
}
