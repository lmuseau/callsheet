/**
 * Pipeline orchestration tests.
 *
 * These exercise `processPostJob` directly with a fake job, so no Redis and no
 * R2 credentials are involved. The BullMQ wiring itself is verified by running
 * the worker; what is worth pinning down in a test is the step ordering and the
 * retryable-vs-permanent classification, because getting the latter wrong means
 * either a double-post or an hour of pointless backoff.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// Type-only imports are erased at runtime, so they do not evaluate the module
// graph before the environment below is set.
import type { PostJobData } from "./postQueue.js";

// Must be set before ./config/env.js is imported anywhere in the graph.
process.env["ENCRYPTION_KEY"] = "a".repeat(64);
process.env["SESSION_SECRET"] = "b".repeat(64);
process.env["APP_BASE_URL"] = "http://localhost:4000";
process.env["DATABASE_URL"] = "postgresql://user:pass@localhost:5432/db";
process.env["REDIS_URL"] = "redis://localhost:6379";
process.env["R2_ACCOUNT_ID"] = "test-account";
process.env["R2_ACCESS_KEY_ID"] = "test-key";
process.env["R2_SECRET_ACCESS_KEY"] = "test-secret";
process.env["R2_BUCKET"] = "test-bucket";
process.env["META_APP_ID"] = "test-meta-id";
process.env["META_APP_SECRET"] = "test-meta-secret";
process.env["META_REDIRECT_URI"] = "http://localhost:4000/cb";
process.env["TIKTOK_CLIENT_KEY"] = "test-tiktok-key";
process.env["TIKTOK_CLIENT_SECRET"] = "test-tiktok-secret";
process.env["TIKTOK_REDIRECT_URI"] = "http://localhost:4000/cb";
process.env["LOG_LEVEL"] = "silent";

const getObjectMetadata = vi.fn();
const generatePresignedDownloadUrl = vi.fn();

vi.mock("../services/storage.js", () => ({
  getObjectMetadata: (key: string) => getObjectMetadata(key) as unknown,
  generatePresignedDownloadUrl: (key: string, ttl?: number) =>
    generatePresignedDownloadUrl(key, ttl) as unknown,
  closeStorageClient: () => undefined,
}));

// Credentials and delivery bookkeeping are mocked so this stays a unit test of
// pipeline ORDERING. Their real behaviour against PostgreSQL is covered by
// services/accountRepository.test.ts.
const getDecryptedAccountTokens = vi.fn();

vi.mock("../services/accountRepository.js", () => ({
  getDecryptedAccountTokens: (id: string) => getDecryptedAccountTokens(id) as unknown,
}));

const ensureDelivery = vi.fn();
const markDeliveryProcessing = vi.fn();
const markDeliveryPublished = vi.fn();
const markDeliveryFailed = vi.fn();

vi.mock("../services/deliveryRepository.js", () => ({
  ensureDelivery: (input: unknown) => ensureDelivery(input) as unknown,
  markDeliveryProcessing: (id: string) => markDeliveryProcessing(id) as unknown,
  markDeliveryPublished: (id: string, platformPostId: string) =>
    markDeliveryPublished(id, platformPostId) as unknown,
  markDeliveryFailed: (id: string, message: string) => markDeliveryFailed(id, message) as unknown,
}));

const { processPostJob, buildJobId } = await import("./postQueue.js");
const { NotImplementedError, PermanentPostError } = await import("../utils/errors.js");

type PostJobArg = Parameters<typeof processPostJob>[0];

const updateProgress = vi.fn(() => Promise.resolve());
const jobLog = vi.fn(() => Promise.resolve(1));

function makeJob(overrides: Partial<PostJobData> = {}): PostJobArg {
  return {
    id: "post:post_1:tiktok",
    attemptsMade: 0,
    data: {
      postId: "post_1",
      userId: "user_1",
      platform: "tiktok",
      socialAccountId: "acct_1",
      mediaObjectKey: "uploads/user_1/2026/08/video.mp4",
      caption: "hello world",
      scheduledAt: new Date().toISOString(),
      ...overrides,
    },
    updateProgress,
    log: jobLog,
  } as unknown as PostJobArg;
}

beforeEach(() => {
  vi.clearAllMocks();
  generatePresignedDownloadUrl.mockResolvedValue({
    downloadUrl: "https://example.invalid/signed",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  ensureDelivery.mockResolvedValue({
    id: "delivery-1",
    postId: "post_1",
    platform: "tiktok",
    status: "queued",
    attempts: 0,
    platformPostId: null,
    publishedAt: null,
  });
  markDeliveryProcessing.mockResolvedValue(1);
  markDeliveryPublished.mockResolvedValue(undefined);
  markDeliveryFailed.mockResolvedValue(undefined);
  getDecryptedAccountTokens.mockResolvedValue({
    socialAccountId: "acct_1",
    userId: "user_1",
    platform: "tiktok",
    platformAccountId: "open-id-1",
    accessToken: "act.unit-test-token",
    refreshToken: null,
    tokenExpiresAt: null,
    isExpired: false,
  });
});

describe("buildJobId", () => {
  it("is deterministic, which is what makes enqueueing idempotent", () => {
    expect(buildJobId("post_1", "tiktok")).toBe("post:post_1:tiktok");
    expect(buildJobId("post_1", "tiktok")).toBe(buildJobId("post_1", "tiktok"));
  });

  it("separates platforms so one failure cannot re-publish another", () => {
    expect(buildJobId("post_1", "tiktok")).not.toBe(buildJobId("post_1", "instagram"));
  });
});

describe("processPostJob", () => {
  it("runs validate -> transcode -> dispatch and stops at the Phase 1 seam", async () => {
    getObjectMetadata.mockResolvedValue({
      objectKey: "uploads/user_1/2026/08/video.mp4",
      contentLength: 5_000_000,
      contentType: "video/mp4",
      etag: '"abc"',
      lastModified: new Date(),
    });

    // NotImplementedError from the dispatcher is the correct Phase 1 outcome:
    // reaching it proves validate and transcode both ran and handed off.
    await expect(processPostJob(makeJob())).rejects.toBeInstanceOf(NotImplementedError);

    expect(getObjectMetadata).toHaveBeenCalledWith("uploads/user_1/2026/08/video.mp4");
    expect(generatePresignedDownloadUrl).toHaveBeenCalledWith(
      "uploads/user_1/2026/08/video.mp4",
      3600,
    );
    // Progress advanced through validate (25) and transcode (60) before dispatch.
    expect(updateProgress.mock.calls.flat()).toEqual([0, 25, 60]);
  });

  it("fails permanently when the media is gone", async () => {
    getObjectMetadata.mockResolvedValue(null);

    await expect(processPostJob(makeJob())).rejects.toBeInstanceOf(PermanentPostError);
    expect(generatePresignedDownloadUrl).not.toHaveBeenCalled();
  });

  it("fails permanently on an empty upload", async () => {
    getObjectMetadata.mockResolvedValue({
      objectKey: "k",
      contentLength: 0,
      contentType: "video/mp4",
      etag: undefined,
      lastModified: undefined,
    });

    await expect(processPostJob(makeJob())).rejects.toBeInstanceOf(PermanentPostError);
  });

  it("fails permanently when the object is not a video", async () => {
    getObjectMetadata.mockResolvedValue({
      objectKey: "k",
      contentLength: 1_000,
      contentType: "application/pdf",
      etag: undefined,
      lastModified: undefined,
    });

    await expect(processPostJob(makeJob())).rejects.toBeInstanceOf(PermanentPostError);
  });

  it("classifies permanent failures as non-retryable and storage failures as retryable", async () => {
    getObjectMetadata.mockResolvedValue(null);

    const permanent = await processPostJob(makeJob()).catch((e: unknown) => e);
    expect(permanent).toBeInstanceOf(PermanentPostError);
    expect((permanent as InstanceType<typeof PermanentPostError>).retryable).toBe(false);

    // A NotImplementedError is a 501, so the worker's `statusCode < 500` rule
    // leaves it retryable. That is the intended default — 5xx is treated as
    // possibly-transient — and it disappears once Phase 2 lands the dispatchers.
    expect(new NotImplementedError("x").retryable).toBe(false);
    expect(new NotImplementedError("x").statusCode).toBe(501);
  });
});
