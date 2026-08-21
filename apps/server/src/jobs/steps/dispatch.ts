/**
 * Pipeline step 3 — platform dispatch.
 *
 * PHASE 2 STATUS: the step now resolves and decrypts real credentials before
 * handing off, but each dispatcher still throws NotImplementedError. That is the
 * intended state while TikTok domain verification and Meta app review complete —
 * everything up to the API call is exercised, only the call itself is stubbed.
 *
 * All three platforms follow the same shape — hand them a URL, poll for the
 * result — so they share one `PlatformDispatcher` interface. The differences
 * that matter for Phase 2 are noted per dispatcher.
 */

import { getDecryptedAccountTokens } from "../../services/accountRepository.js";
import { generatePresignedDownloadUrl } from "../../services/storage.js";
import { NotImplementedError, PermanentPostError } from "../../utils/errors.js";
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

export type PlatformDispatcher = (input: DispatchInput) => Promise<DispatchResult>;

/**
 * TikTok Content Posting API.
 *
 * Phase 2 notes:
 *   - `POST /v2/post/publish/video/init/` with `source: PULL_FROM_URL`.
 *   - PULL_FROM_URL requires the URL's domain to be verified in the TikTok
 *     developer console. A presigned R2 URL will NOT work until the R2 custom
 *     domain is added and verified — this is the main integration blocker.
 *   - Unaudited apps can only post to the creator's own private drafts.
 *   - Publishing is async: poll `/v2/post/publish/status/fetch/` for
 *     PUBLISH_COMPLETE before reporting success.
 */
const dispatchToTikTok: PlatformDispatcher = (input) => {
  throw new NotImplementedError("TikTok dispatch is not implemented yet (Phase 2)", {
    context: { postId: input.postId, platform: "tiktok" },
  });
};

/**
 * Instagram Reels via the Meta Graph API.
 *
 * Phase 2 notes:
 *   - Two calls: `POST /{ig-user-id}/media` with `media_type=REELS` and
 *     `video_url`, then `POST /{ig-user-id}/media_publish` with the creation id.
 *   - The container is not ready immediately — poll `status_code` until
 *     FINISHED. Publishing early returns a confusing generic error.
 *   - Requires an Instagram Business or Creator account linked to a Page.
 *   - Rate limit is 25 published posts per IG user per 24h; a 429 here is
 *     retryable but should back off by hours, not seconds.
 */
const dispatchToInstagram: PlatformDispatcher = (input) => {
  throw new NotImplementedError("Instagram Reels dispatch is not implemented yet (Phase 2)", {
    context: { postId: input.postId, platform: "instagram" },
  });
};

/**
 * Facebook Reels via the Meta Graph API.
 *
 * Phase 2 notes:
 *   - Separate endpoint from Instagram despite the shared app:
 *     `POST /{page-id}/video_reels`, start → upload → finish phases.
 *   - Authenticates with a Page access token, not the user token. Exchange the
 *     user token for a long-lived one, then fetch the Page token from
 *     `/me/accounts`.
 */
const dispatchToFacebook: PlatformDispatcher = (input) => {
  throw new NotImplementedError("Facebook Reels dispatch is not implemented yet (Phase 2)", {
    context: { postId: input.postId, platform: "facebook" },
  });
};

/**
 * Dispatcher registry.
 *
 * Typed as a total `Record<Platform, ...>`, so adding a platform to `PLATFORMS`
 * is a compile error until a dispatcher exists for it.
 */
export const dispatchers: Readonly<Record<Platform, PlatformDispatcher>> = Object.freeze({
  tiktok: dispatchToTikTok,
  instagram: dispatchToInstagram,
  facebook: dispatchToFacebook,
});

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
 * @throws {NotImplementedError} Always, in Phase 1.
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
