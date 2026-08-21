/**
 * Instagram and Facebook dispatcher tests.
 *
 * MSW intercepts at the HTTP layer, so these exercise the drivers' real request
 * construction — URLs, form encoding, phase ordering — rather than a mocked
 * client that would happily agree with whatever the driver did.
 */

import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const { applyTestEnv } = await import("../../db/testing.js");
applyTestEnv();

const { dispatchToInstagram } = await import("./instagram.js");
const { dispatchToFacebook } = await import("./facebook.js");
const { dispatchers } = await import("./index.js");
const { NotImplementedError, PermanentPostError, RetryablePostError } = await import(
  "../../utils/errors.js"
);

const GRAPH = "https://graph.facebook.com/v25.0";
const RUPLOAD = "https://rupload.facebook.com";
const TOKEN = "EAAsecretPageToken";

/** Production polls every 20s for 5 minutes; tests must not wait on that. */
const FAST = { intervalMs: 1, timeoutMs: 50 };

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const baseInput = {
  postId: "post_1",
  userId: "user_1",
  socialAccountId: "acct_1",
  caption: "a caption",
  mediaUrl: "https://media.test/video.mp4?sig=abc",
  accessToken: TOKEN,
  media: { objectKey: "k", contentType: "video/mp4", contentLength: 100, transcoded: false },
};

const igInput = { ...baseInput, platform: "instagram" as const, platformAccountId: "ig_123" };
const fbInput = { ...baseInput, platform: "facebook" as const, platformAccountId: "page_123" };

describe("Instagram dispatcher", () => {
  it("creates a container, polls to FINISHED, then publishes", async () => {
    const calls: string[] = [];

    server.use(
      http.post(`${GRAPH}/ig_123/media`, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        calls.push("create");
        // Hosted-URL ingestion: Instagram fetches the file itself.
        expect(body.get("media_type")).toBe("REELS");
        expect(body.get("video_url")).toBe(igInput.mediaUrl);
        expect(body.get("caption")).toBe("a caption");
        return HttpResponse.json({ id: "container_1" });
      }),
      http.get(`${GRAPH}/container_1`, () => {
        calls.push("poll");
        return HttpResponse.json({ status_code: "FINISHED" });
      }),
      http.post(`${GRAPH}/ig_123/media_publish`, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        calls.push("publish");
        expect(body.get("creation_id")).toBe("container_1");
        return HttpResponse.json({ id: "ig_media_9" });
      }),
    );

    const result = await dispatchToInstagram(igInput, FAST);

    expect(result).toMatchObject({ platform: "instagram", platformPostId: "ig_media_9" });
    expect(calls).toEqual(["create", "poll", "publish"]);
  });

  it("does not publish while the container is still processing", async () => {
    let published = false;
    let polls = 0;

    server.use(
      http.post(`${GRAPH}/ig_123/media`, () => HttpResponse.json({ id: "c1" })),
      http.get(`${GRAPH}/c1`, () => {
        polls += 1;
        return HttpResponse.json({ status_code: polls < 2 ? "IN_PROGRESS" : "FINISHED" });
      }),
      http.post(`${GRAPH}/ig_123/media_publish`, () => {
        published = true;
        return HttpResponse.json({ id: "m1" });
      }),
    );

    await dispatchToInstagram(igInput, FAST);

    expect(polls).toBeGreaterThanOrEqual(2);
    expect(published).toBe(true);
  });

  it.each(["ERROR", "EXPIRED"])("fails permanently on container status %s", async (status) => {
    server.use(
      http.post(`${GRAPH}/ig_123/media`, () => HttpResponse.json({ id: "c1" })),
      http.get(`${GRAPH}/c1`, () => HttpResponse.json({ status_code: status })),
    );

    await expect(dispatchToInstagram(igInput, FAST)).rejects.toBeInstanceOf(PermanentPostError);
  });

  it("treats an unknown status as still processing, never as success", async () => {
    // Reporting a publish that never happened is the worst available failure.
    server.use(
      http.post(`${GRAPH}/ig_123/media`, () => HttpResponse.json({ id: "c1" })),
      http.get(`${GRAPH}/c1`, () => HttpResponse.json({ status_code: "SOMETHING_NEW" })),
    );

    await expect(dispatchToInstagram(igInput, FAST)).rejects.toBeInstanceOf(RetryablePostError);
  });

  it("rejects an over-long caption before calling the API", async () => {
    let called = false;
    server.use(
      http.post(`${GRAPH}/ig_123/media`, () => {
        called = true;
        return HttpResponse.json({ id: "c1" });
      }),
    );

    await expect(
      dispatchToInstagram({ ...igInput, caption: "x".repeat(2_300) }, FAST),
    ).rejects.toBeInstanceOf(PermanentPostError);
    expect(called).toBe(false);
  });

  it("classifies a rate limit as retryable", async () => {
    server.use(
      http.post(`${GRAPH}/ig_123/media`, () =>
        HttpResponse.json({ error: { message: "limit reached" } }, { status: 429 }),
      ),
    );

    await expect(dispatchToInstagram(igInput, FAST)).rejects.toBeInstanceOf(RetryablePostError);
  });

  it("classifies an invalid token as permanent", async () => {
    server.use(
      http.post(`${GRAPH}/ig_123/media`, () =>
        HttpResponse.json({ error: { message: "invalid token", code: 190 } }, { status: 401 }),
      ),
    );

    await expect(dispatchToInstagram(igInput, FAST)).rejects.toBeInstanceOf(PermanentPostError);
  });
});

describe("Facebook dispatcher", () => {
  function happyPath(calls: string[]) {
    return [
      http.post(`${GRAPH}/page_123/video_reels`, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        const phase = body.get("upload_phase");
        calls.push(phase ?? "?");

        if (phase === "start") return HttpResponse.json({ video_id: "vid_1" });

        expect(body.get("video_id")).toBe("vid_1");
        expect(body.get("video_state")).toBe("PUBLISHED");
        return HttpResponse.json({ success: true, post_id: "fb_post_7" });
      }),
      http.post(`${RUPLOAD}/video-upload/v25.0/vid_1`, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        calls.push("transfer");
        // file_url, not binary chunks — no bytes through the worker.
        expect(body.get("file_url")).toBe(fbInput.mediaUrl);
        return HttpResponse.json({ success: true });
      }),
      http.get(`${GRAPH}/vid_1`, () => {
        calls.push("poll");
        return HttpResponse.json({ status: { processing_phase: { status: "complete" } } });
      }),
    ];
  }

  it("runs start → transfer → poll → finish in order", async () => {
    const calls: string[] = [];
    server.use(...happyPath(calls));

    const result = await dispatchToFacebook(fbInput, FAST);

    expect(result).toMatchObject({ platform: "facebook", platformPostId: "fb_post_7" });
    expect(calls).toEqual(["start", "transfer", "poll", "finish"]);
  });

  it("falls back to the video id when no post_id is returned", async () => {
    server.use(
      http.post(`${GRAPH}/page_123/video_reels`, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        return body.get("upload_phase") === "start"
          ? HttpResponse.json({ video_id: "vid_1" })
          : HttpResponse.json({ success: true });
      }),
      http.post(`${RUPLOAD}/video-upload/v25.0/vid_1`, () => HttpResponse.json({ success: true })),
      http.get(`${GRAPH}/vid_1`, () =>
        HttpResponse.json({ status: { processing_phase: { status: "complete" } } }),
      ),
    );

    await expect(dispatchToFacebook(fbInput, FAST)).resolves.toMatchObject({ platformPostId: "vid_1" });
  });

  it("fails permanently when processing errors", async () => {
    server.use(
      http.post(`${GRAPH}/page_123/video_reels`, () => HttpResponse.json({ video_id: "vid_1" })),
      http.post(`${RUPLOAD}/video-upload/v25.0/vid_1`, () => HttpResponse.json({ success: true })),
      http.get(`${GRAPH}/vid_1`, () =>
        HttpResponse.json({
          status: { processing_phase: { status: "error", error: { message: "bad codec" } } },
        }),
      ),
    );

    await expect(dispatchToFacebook(fbInput, FAST)).rejects.toThrow(/bad codec/);
  });
});

describe("registry", () => {
  it("covers every platform", () => {
    expect(Object.keys(dispatchers).sort()).toEqual(["facebook", "instagram", "tiktok"]);
  });

  it("still reports TikTok as unavailable, with a reason", async () => {
    // Deferred deliberately: PULL_FROM_URL needs a verified media domain.
    await expect(
      dispatchers.tiktok({ ...baseInput, platform: "tiktok", platformAccountId: "tt" }),
    ).rejects.toBeInstanceOf(NotImplementedError);
  });
});
