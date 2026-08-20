/**
 * Pipeline step 3 — platform dispatch.
 *
 * PHASE 1 STATUS: typed seams only. Each dispatcher throws NotImplementedError.
 *
 * All three platforms follow the same shape — hand them a URL, poll for the
 * result — so they share one `PlatformDispatcher` interface. The differences
 * that matter for Phase 2 are noted per dispatcher.
 */

import { generatePresignedDownloadUrl } from "../../services/storage.js";
import { NotImplementedError } from "../../utils/errors.js";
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

  const { downloadUrl } = await generatePresignedDownloadUrl(input.media.objectKey, 3600);

  // Note the absence of `mediaUrl` here — it is a working read credential.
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
  });
}
