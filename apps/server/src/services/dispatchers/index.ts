/**
 * Dispatcher registry.
 *
 * Typed as a total Record<Platform, ...>, so adding a platform to PLATFORMS is a
 * compile error until a dispatcher exists for it.
 */

import { NotImplementedError } from "../../utils/errors.js";
import type { DispatchInput, DispatchResult, Platform } from "../../jobs/steps/dispatch.js";
import { dispatchToFacebook } from "./facebook.js";
import { dispatchToInstagram } from "./instagram.js";

export type PlatformDispatcher = (input: DispatchInput) => Promise<DispatchResult>;

/**
 * TikTok remains stubbed.
 *
 * Deferred deliberately, not forgotten: PULL_FROM_URL verifies the *domain*
 * serving the video, and *.r2.cloudflarestorage.com belongs to Cloudflare, so
 * TikTok needs an R2 custom domain (a paid registration). TikTok also rejects
 * http/localhost redirect URIs, so the OAuth leg needs a tunnel or a deployed
 * host. Integration notes live in jobs/steps/dispatch.ts.
 */
const dispatchToTikTok: PlatformDispatcher = (input) =>
  Promise.reject(
    new NotImplementedError(
      "TikTok publishing is not enabled yet — it requires a verified media domain. See docs/SETUP.md §6.",
      { context: { postId: input.postId, platform: "tiktok" } },
    ),
  );

export const dispatchers: Readonly<Record<Platform, PlatformDispatcher>> = Object.freeze({
  tiktok: dispatchToTikTok,
  instagram: dispatchToInstagram,
  facebook: dispatchToFacebook,
});
