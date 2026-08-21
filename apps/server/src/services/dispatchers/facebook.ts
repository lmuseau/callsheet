/**
 * Facebook Reels publishing to a Page.
 *
 * Three phases: `start` opens an upload session, the transfer step hands
 * Facebook a hosted URL to fetch, and `finish` publishes.
 *
 * Note the transfer uses `file_url` rather than streaming binary chunks. The
 * documented chunked path would pull the whole video through this worker, which
 * is precisely what the direct-to-R2 design exists to avoid — a 500MB reel would
 * exhaust a free-tier dyno.
 *
 * This requires a PAGE access token, not a user token.
 */

import { env } from "../../config/env.js";
import { PermanentPostError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import { platformFetch, pollUntilComplete } from "./http.js";
import type { DispatchInput, DispatchResult } from "../../jobs/steps/dispatch.js";

const log = createLogger("dispatchers:facebook");

export interface PollTimings {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 20_000;
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;
const MAX_DESCRIPTION_LENGTH = 2_200;

function graphUrl(path: string): string {
  return `https://graph.facebook.com/${env.META_GRAPH_VERSION}${path}`;
}

interface StartResponse {
  video_id: string;
  upload_url?: string;
}

interface FinishResponse {
  success?: boolean;
  post_id?: string;
}

interface VideoStatus {
  status?: {
    video_status?: string;
    uploading_phase?: { status?: string };
    processing_phase?: { status?: string; error?: { message?: string } };
    publishing_phase?: { status?: string };
  };
}

export async function dispatchToFacebook(
  input: DispatchInput,
  timings: PollTimings = {},
): Promise<DispatchResult> {
  const { postId, caption, mediaUrl, accessToken, platformAccountId } = input;

  if (caption.length > MAX_DESCRIPTION_LENGTH) {
    throw new PermanentPostError(
      `Description is ${String(caption.length)} characters; Facebook allows ${String(MAX_DESCRIPTION_LENGTH)}.`,
      { context: { postId, platform: "facebook" } },
    );
  }

  const context = { postId, platform: "facebook", pageId: platformAccountId };

  // Phase 1 — start.
  const started = await platformFetch<StartResponse>({
    url: graphUrl(`/${platformAccountId}/video_reels`),
    method: "POST",
    accessToken,
    form: { upload_phase: "start" },
    context: { ...context, step: "start" },
  });

  log.info({ ...context, videoId: started.video_id }, "Opened Facebook Reels upload session");

  // Phase 2 — hand Facebook the URL and let it pull the file.
  await platformFetch<Record<string, unknown>>({
    url: `https://rupload.facebook.com/video-upload/${env.META_GRAPH_VERSION}/${started.video_id}`,
    method: "POST",
    accessToken,
    form: { file_url: mediaUrl },
    context: { ...context, step: "transfer" },
  });

  // Facebook ingests asynchronously; publishing before it finishes fails.
  await pollUntilComplete<VideoStatus>({
    poll: () =>
      platformFetch<VideoStatus>({
        url: `${graphUrl(`/${started.video_id}`)}?fields=status`,
        accessToken,
        context: { ...context, step: "poll_status" },
      }),
    isDone: (value) => value.status?.processing_phase?.status === "complete",
    isFailed: (value) => {
      if (value.status?.processing_phase?.status !== "error") return null;
      return (
        value.status.processing_phase.error?.message ??
        "Facebook failed to process the video. Check it meets Reels format requirements."
      );
    },
    intervalMs: timings.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: timings.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    context: { ...context, videoId: started.video_id },
  });

  // Phase 3 — finish, which is what actually publishes the reel.
  const finished = await platformFetch<FinishResponse>({
    url: graphUrl(`/${platformAccountId}/video_reels`),
    method: "POST",
    accessToken,
    form: {
      upload_phase: "finish",
      video_id: started.video_id,
      video_state: "PUBLISHED",
      description: caption,
    },
    context: { ...context, step: "finish" },
  });

  // `post_id` is absent on some responses; the video id is the durable handle.
  const platformPostId = finished.post_id ?? started.video_id;

  log.info({ ...context, platformPostId }, "Published Facebook Reel");

  return {
    platform: "facebook",
    platformPostId,
    publishedAt: new Date().toISOString(),
  };
}
