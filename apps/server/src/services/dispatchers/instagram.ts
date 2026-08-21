/**
 * Instagram Reels publishing via the Graph API.
 *
 * Three steps: create a media container pointing at a hosted video URL, poll
 * until Instagram finishes ingesting it, then publish the container.
 *
 * The polling step is not optional. The container is not ready immediately, and
 * publishing early returns a generic, unhelpful error. Meta's guidance is to
 * check once a minute for up to five minutes.
 */

import { env } from "../../config/env.js";
import { PermanentPostError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import { platformFetch, pollUntilComplete } from "./http.js";
import type { DispatchInput, DispatchResult } from "../../jobs/steps/dispatch.js";

const log = createLogger("dispatchers:instagram");

/**
 * Meta recommends once per minute for no more than five minutes.
 *
 * Overridable per call so tests do not wait on wall-clock time; production
 * callers use the defaults.
 */
export interface PollTimings {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 20_000;
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;

/** Instagram truncates beyond this; rejecting early gives a clearer error. */
const MAX_CAPTION_LENGTH = 2_200;

function graphUrl(path: string): string {
  return `https://graph.facebook.com/${env.META_GRAPH_VERSION}${path}`;
}

interface ContainerResponse {
  id: string;
}

interface ContainerStatus {
  status_code?: string;
  status?: string;
}

/**
 * Documented container states.
 *
 * Anything not listed is treated as "still processing" rather than as success.
 * Guessing a terminal state wrong means recording a publish that never happened.
 */
const TERMINAL_FAILURES: Record<string, string> = {
  ERROR: "Instagram failed to process the video. Check it meets Reels format requirements (MP4/MOV, H.264, up to 15 minutes, 9:16).",
  EXPIRED: "The upload container expired before it could be published — Instagram allows 24 hours.",
};

export async function dispatchToInstagram(
  input: DispatchInput,
  timings: PollTimings = {},
): Promise<DispatchResult> {
  const { postId, caption, mediaUrl, accessToken, platformAccountId } = input;

  if (caption.length > MAX_CAPTION_LENGTH) {
    throw new PermanentPostError(
      `Caption is ${String(caption.length)} characters; Instagram allows ${String(MAX_CAPTION_LENGTH)}.`,
      { context: { postId, platform: "instagram" } },
    );
  }

  const context = { postId, platform: "instagram", igUserId: platformAccountId };

  // Step 1 — container. `video_url` means Instagram fetches the file itself, so
  // no bytes pass through this worker.
  const container = await platformFetch<ContainerResponse>({
    url: graphUrl(`/${platformAccountId}/media`),
    method: "POST",
    accessToken,
    form: {
      media_type: "REELS",
      video_url: mediaUrl,
      caption,
    },
    context: { ...context, step: "create_container" },
  });

  log.info({ ...context, containerId: container.id }, "Created Instagram media container");

  // Step 2 — wait for ingestion.
  await pollUntilComplete<ContainerStatus>({
    poll: () =>
      platformFetch<ContainerStatus>({
        url: `${graphUrl(`/${container.id}`)}?fields=status_code`,
        accessToken,
        context: { ...context, step: "poll_container" },
      }),
    isDone: (value) => value.status_code === "FINISHED" || value.status_code === "PUBLISHED",
    isFailed: (value) => {
      const code = value.status_code ?? "";
      return TERMINAL_FAILURES[code] ?? null;
    },
    intervalMs: timings.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: timings.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    context: { ...context, containerId: container.id },
  });

  // Step 3 — publish.
  const published = await platformFetch<ContainerResponse>({
    url: graphUrl(`/${platformAccountId}/media_publish`),
    method: "POST",
    accessToken,
    form: { creation_id: container.id },
    context: { ...context, step: "publish" },
  });

  log.info({ ...context, mediaId: published.id }, "Published Instagram Reel");

  return {
    platform: "instagram",
    platformPostId: published.id,
    publishedAt: new Date().toISOString(),
  };
}
