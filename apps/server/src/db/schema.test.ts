/**
 * Schema integration tests — run against a real PostgreSQL.
 *
 * These assert the guarantees that live in the database rather than in
 * TypeScript: constraints, cascades, defaults and enum domains. A unit test
 * cannot tell you whether `ON DELETE restrict` is actually enforced.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applyTestEnv,
  setupTestDatabase,
  skipMessage,
  teardownTestDatabase,
  truncateAll,
  type TestDatabase,
} from "./testing.js";

applyTestEnv();

const { mediaAssets, postDeliveries, scheduledPosts, socialAccounts, users } = await import(
  "./schema.js"
);
const { eq } = await import("drizzle-orm");

let db: TestDatabase;
let available = false;
let reason = "";

beforeAll(async () => {
  const handle = await setupTestDatabase();
  if (handle.available) {
    db = handle.db;
    available = true;
  } else {
    reason = handle.reason;
    console.warn(skipMessage(reason));
  }
});

afterAll(async () => {
  await teardownTestDatabase();
});

beforeEach(async () => {
  if (available) await truncateAll();
});

async function seedUser(email = "leo@example.com"): Promise<string> {
  const [row] = await db.insert(users).values({ email }).returning({ id: users.id });
  return row!.id;
}

async function seedMedia(userId: string, objectKey = "uploads/u/2026/08/a.mp4"): Promise<string> {
  const [row] = await db
    .insert(mediaAssets)
    .values({ userId, objectKey, contentType: "video/mp4", fileSizeBytes: 1_048_576 })
    .returning({ id: mediaAssets.id });
  return row!.id;
}

async function seedPost(userId: string, mediaAssetId: string): Promise<string> {
  const [row] = await db
    .insert(scheduledPosts)
    .values({ userId, mediaAssetId, caption: "hello", scheduledAt: new Date() })
    .returning({ id: scheduledPosts.id });
  return row!.id;
}

async function seedAccount(userId: string, platform: "tiktok" | "instagram" = "tiktok") {
  const [row] = await db
    .insert(socialAccounts)
    .values({
      userId,
      platform,
      platformAccountId: `acct-${platform}`,
      encryptedAccessToken: "v1.aaa.bbb.ccc",
    })
    .returning({ id: socialAccounts.id });
  return row!.id;
}

describe("schema", () => {
  it("round-trips a user with generated id and timestamps", async () => {
    if (!available) return;

    const [row] = await db
      .insert(users)
      .values({ email: "round@trip.test" })
      .returning();

    expect(row!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row!.email).toBe("round@trip.test");
    expect(row!.createdAt).toBeInstanceOf(Date);
    expect(row!.updatedAt).toBeInstanceOf(Date);
  });

  it("preserves timezone across a write/read cycle", async () => {
    if (!available) return;

    const userId = await seedUser();
    const mediaId = await seedMedia(userId);
    // A time expressed in a non-UTC offset must come back as the same instant.
    const scheduledAt = new Date("2026-12-25T09:30:00.000-05:00");

    const postId = await seedPost(userId, mediaId);
    await db.update(scheduledPosts).set({ scheduledAt }).where(eq(scheduledPosts.id, postId));

    const [row] = await db
      .select({ scheduledAt: scheduledPosts.scheduledAt })
      .from(scheduledPosts)
      .where(eq(scheduledPosts.id, postId));

    expect(row!.scheduledAt.toISOString()).toBe(scheduledAt.toISOString());
  });

  it("rejects a duplicate email", async () => {
    if (!available) return;

    await seedUser("dupe@example.com");
    await expect(seedUser("dupe@example.com")).rejects.toThrow();
  });

  it("applies column defaults", async () => {
    if (!available) return;

    const userId = await seedUser();
    const mediaId = await seedMedia(userId);

    const [media] = await db
      .select({ status: mediaAssets.status })
      .from(mediaAssets)
      .where(eq(mediaAssets.id, mediaId));

    expect(media!.status).toBe("pending_upload");
  });

  it("stores a bigint file size beyond int4 range", async () => {
    if (!available) return;

    const userId = await seedUser();
    // 4 GB — a legal TikTok upload, and larger than int4 can hold.
    const fourGiB = 4 * 1024 * 1024 * 1024;

    const [row] = await db
      .insert(mediaAssets)
      .values({
        userId,
        objectKey: "uploads/u/2026/08/big.mp4",
        contentType: "video/mp4",
        fileSizeBytes: fourGiB,
      })
      .returning({ size: mediaAssets.fileSizeBytes });

    expect(row!.size).toBe(fourGiB);
  });

  it("rejects a value outside the platform enum", async () => {
    if (!available) return;

    const userId = await seedUser();
    await expect(
      db.insert(socialAccounts).values({
        userId,
        // Cast through unknown rather than @ts-expect-error: the overload
        // failure surfaces on `.values(...)`, not on this property, so the
        // directive would land on the wrong line. TypeScript already rejects
        // "youtube"; this test exists to prove PostgreSQL rejects it too.
        platform: "youtube" as unknown as "tiktok",
        platformAccountId: "x",
        encryptedAccessToken: "v1.a.b.c",
      }),
    ).rejects.toThrow();
  });

  it("cascades deletes from users to their accounts", async () => {
    if (!available) return;

    const userId = await seedUser();
    await seedAccount(userId);

    await db.delete(users).where(eq(users.id, userId));

    const remaining = await db.select().from(socialAccounts);
    expect(remaining).toHaveLength(0);
  });

  it("refuses to delete media that a scheduled post depends on", async () => {
    if (!available) return;

    const userId = await seedUser();
    const mediaId = await seedMedia(userId);
    await seedPost(userId, mediaId);

    // ON DELETE restrict: losing the video out from under a scheduled post
    // should be refused, not silently cancel the post.
    await expect(db.delete(mediaAssets).where(eq(mediaAssets.id, mediaId))).rejects.toThrow();
  });

  it("enforces one delivery per (post, platform)", async () => {
    if (!available) return;

    const userId = await seedUser();
    const mediaId = await seedMedia(userId);
    const postId = await seedPost(userId, mediaId);
    const accountId = await seedAccount(userId, "tiktok");

    await db
      .insert(postDeliveries)
      .values({ postId, socialAccountId: accountId, platform: "tiktok" });

    // The storage-level twin of the queue's deterministic job id.
    await expect(
      db.insert(postDeliveries).values({ postId, socialAccountId: accountId, platform: "tiktok" }),
    ).rejects.toThrow();
  });

  it("allows the same post to reach different platforms", async () => {
    if (!available) return;

    const userId = await seedUser();
    const mediaId = await seedMedia(userId);
    const postId = await seedPost(userId, mediaId);
    const tiktokId = await seedAccount(userId, "tiktok");
    const instagramId = await seedAccount(userId, "instagram");

    await db.insert(postDeliveries).values([
      { postId, socialAccountId: tiktokId, platform: "tiktok" },
      { postId, socialAccountId: instagramId, platform: "instagram" },
    ]);

    const rows = await db.select().from(postDeliveries).where(eq(postDeliveries.postId, postId));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.attempts === 0 && r.status === "queued")).toBe(true);
  });
});
