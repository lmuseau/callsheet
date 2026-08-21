/**
 * Account repository integration tests.
 *
 * The point of these is the claim "tokens are encrypted at rest". That can only
 * be proven by reading the raw column back out of PostgreSQL and checking the
 * plaintext is not in it — which is exactly what the first test does.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applyTestEnv,
  setupTestDatabase,
  skipMessage,
  teardownTestDatabase,
  truncateAll,
  type TestDatabase,
} from "../db/testing.js";

// Must run before any application module is imported: the repository binds its
// database singleton from env at import time.
applyTestEnv();

const { saveSocialAccount, getDecryptedAccountTokens, listSocialAccounts, findSocialAccount } =
  await import("./accountRepository.js");
const { ensureDelivery, markDeliveryProcessing, markDeliveryPublished, markDeliveryFailed, findDelivery } =
  await import("./deliveryRepository.js");
const { socialAccounts, users, mediaAssets, scheduledPosts } = await import("../db/schema.js");
const { NotFoundError, TokenDecryptionError } = await import("../utils/errors.js");
const { eq } = await import("drizzle-orm");

const ACCESS_TOKEN = "act.1a2b3c4d5e6f!secret-access-token-value";
const REFRESH_TOKEN = "rft.9z8y7x!secret-refresh-token-value";

let db: TestDatabase;
let available = false;

beforeAll(async () => {
  const handle = await setupTestDatabase();
  if (handle.available) {
    db = handle.db;
    available = true;
  } else {
    console.warn(skipMessage(handle.reason));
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

describe("saveSocialAccount", () => {
  it("stores the token as ciphertext, never as plaintext", async () => {
    if (!available) return;

    const userId = await seedUser();
    const saved = await saveSocialAccount({
      userId,
      platform: "tiktok",
      platformAccountId: "open-id-1",
      accountName: "@leo",
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
    });

    // Read the raw column, bypassing the repository entirely.
    const [raw] = await db
      .select({
        access: socialAccounts.encryptedAccessToken,
        refresh: socialAccounts.encryptedRefreshToken,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, saved.id));

    expect(raw!.access).toMatch(/^v1\./);
    expect(raw!.access).not.toContain(ACCESS_TOKEN);
    expect(raw!.refresh).toMatch(/^v1\./);
    expect(raw!.refresh).not.toContain(REFRESH_TOKEN);
  });

  it("never returns credentials in the summary", async () => {
    if (!available) return;

    const userId = await seedUser();
    const saved = await saveSocialAccount({
      userId,
      platform: "tiktok",
      platformAccountId: "open-id-1",
      accessToken: ACCESS_TOKEN,
    });

    expect(JSON.stringify(saved)).not.toContain(ACCESS_TOKEN);
    expect(Object.keys(saved)).not.toContain("encryptedAccessToken");
  });

  it("round-trips the token through decryption", async () => {
    if (!available) return;

    const userId = await seedUser();
    const saved = await saveSocialAccount({
      userId,
      platform: "tiktok",
      platformAccountId: "open-id-1",
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
    });

    const tokens = await getDecryptedAccountTokens(saved.id);

    expect(tokens.accessToken).toBe(ACCESS_TOKEN);
    expect(tokens.refreshToken).toBe(REFRESH_TOKEN);
    expect(tokens.isExpired).toBe(false);
  });

  it("handles a platform that issues no refresh token", async () => {
    if (!available) return;

    const userId = await seedUser();
    const saved = await saveSocialAccount({
      userId,
      platform: "facebook",
      platformAccountId: "page-1",
      accessToken: ACCESS_TOKEN,
    });

    const tokens = await getDecryptedAccountTokens(saved.id);
    expect(tokens.refreshToken).toBeNull();
  });

  it("is idempotent: reconnecting updates in place and keeps the row id", async () => {
    if (!available) return;

    const userId = await seedUser();
    const base = {
      userId,
      platform: "tiktok" as const,
      platformAccountId: "open-id-1",
      accessToken: ACCESS_TOKEN,
    };

    const first = await saveSocialAccount(base);
    const second = await saveSocialAccount({ ...base, accessToken: "act.rotated-token" });

    // Same row: any delivery already pointing at this account stays valid.
    expect(second.id).toBe(first.id);
    expect(await db.select().from(socialAccounts)).toHaveLength(1);

    const tokens = await getDecryptedAccountTokens(first.id);
    expect(tokens.accessToken).toBe("act.rotated-token");
  });

  it("keeps separate rows per platform for the same user", async () => {
    if (!available) return;

    const userId = await seedUser();
    await saveSocialAccount({
      userId, platform: "tiktok", platformAccountId: "a", accessToken: ACCESS_TOKEN,
    });
    await saveSocialAccount({
      userId, platform: "instagram", platformAccountId: "a", accessToken: ACCESS_TOKEN,
    });

    expect(await listSocialAccounts(userId)).toHaveLength(2);
  });

  it("reports expiry from the stored timestamp", async () => {
    if (!available) return;

    const userId = await seedUser();
    const saved = await saveSocialAccount({
      userId,
      platform: "tiktok",
      platformAccountId: "open-id-1",
      accessToken: ACCESS_TOKEN,
      tokenExpiresAt: new Date(Date.now() - 60_000),
    });

    expect((await getDecryptedAccountTokens(saved.id)).isExpired).toBe(true);
  });
});

describe("AAD binding", () => {
  it("refuses to decrypt a ciphertext moved to another user's row", async () => {
    if (!available) return;

    const victimId = await seedUser("victim@example.com");
    const attackerId = await seedUser("attacker@example.com");

    const victim = await saveSocialAccount({
      userId: victimId,
      platform: "tiktok",
      platformAccountId: "victim-account",
      accessToken: ACCESS_TOKEN,
    });

    const attacker = await saveSocialAccount({
      userId: attackerId,
      platform: "tiktok",
      platformAccountId: "attacker-account",
      accessToken: "act.attackers-own-token",
    });

    const [stolen] = await db
      .select({ token: socialAccounts.encryptedAccessToken })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, victim.id));

    // Someone with write access to the database copies the victim's ciphertext
    // into their own row. AAD is bound to userId/platform/platformAccountId, so
    // the integrity check fails rather than handing over the victim's token.
    await db
      .update(socialAccounts)
      .set({ encryptedAccessToken: stolen!.token })
      .where(eq(socialAccounts.id, attacker.id));

    await expect(getDecryptedAccountTokens(attacker.id)).rejects.toBeInstanceOf(
      TokenDecryptionError,
    );
  });

  it("still decrypts after a reconnect changes the token", async () => {
    if (!available) return;

    const userId = await seedUser();
    const base = {
      userId, platform: "tiktok" as const, platformAccountId: "open-id-1",
    };

    const saved = await saveSocialAccount({ ...base, accessToken: ACCESS_TOKEN });
    await saveSocialAccount({ ...base, accessToken: "act.second" });
    await saveSocialAccount({ ...base, accessToken: "act.third" });

    // Regression guard: an AAD derived from the row uuid would break here,
    // because upsert keeps the original id while the caller never sees it.
    expect((await getDecryptedAccountTokens(saved.id)).accessToken).toBe("act.third");
  });

  it("throws NotFoundError for an unknown account", async () => {
    if (!available) return;

    await expect(
      getDecryptedAccountTokens("00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("finds an account by its platform identity without exposing tokens", async () => {
    if (!available) return;

    const userId = await seedUser();
    await saveSocialAccount({
      userId, platform: "tiktok", platformAccountId: "open-id-1", accessToken: ACCESS_TOKEN,
    });

    const found = await findSocialAccount(userId, "tiktok", "open-id-1");
    expect(found?.platformAccountId).toBe("open-id-1");
    expect(JSON.stringify(found)).not.toContain(ACCESS_TOKEN);
    expect(await findSocialAccount(userId, "tiktok", "nope")).toBeNull();
  });
});

describe("delivery idempotency states", () => {
  async function seedPostChain(): Promise<{ postId: string; accountId: string }> {
    const userId = await seedUser();
    const [media] = await db
      .insert(mediaAssets)
      .values({ userId, objectKey: `uploads/${userId}/a.mp4`, contentType: "video/mp4" })
      .returning({ id: mediaAssets.id });
    const [post] = await db
      .insert(scheduledPosts)
      .values({ userId, mediaAssetId: media!.id, scheduledAt: new Date() })
      .returning({ id: scheduledPosts.id });
    const account = await saveSocialAccount({
      userId, platform: "tiktok", platformAccountId: "open-id-1", accessToken: ACCESS_TOKEN,
    });
    return { postId: post!.id, accountId: account.id };
  }

  it("ensureDelivery is idempotent across repeated attempts", async () => {
    if (!available) return;

    const { postId, accountId } = await seedPostChain();

    const first = await ensureDelivery({ postId, socialAccountId: accountId, platform: "tiktok" });
    const second = await ensureDelivery({ postId, socialAccountId: accountId, platform: "tiktok" });

    expect(second.id).toBe(first.id);
    expect(second.status).toBe("queued");
  });

  it("counts attempts monotonically across retries", async () => {
    if (!available) return;

    const { postId, accountId } = await seedPostChain();
    const delivery = await ensureDelivery({
      postId, socialAccountId: accountId, platform: "tiktok",
    });

    expect(await markDeliveryProcessing(delivery.id)).toBe(1);
    expect(await markDeliveryProcessing(delivery.id)).toBe(2);
    expect(await markDeliveryProcessing(delivery.id)).toBe(3);

    // Re-ensuring mid-flight must not reset the count.
    await ensureDelivery({ postId, socialAccountId: accountId, platform: "tiktok" });
    expect(await markDeliveryProcessing(delivery.id)).toBe(4);
  });

  it("records a published delivery and clears any prior error", async () => {
    if (!available) return;

    const { postId, accountId } = await seedPostChain();
    const delivery = await ensureDelivery({
      postId, socialAccountId: accountId, platform: "tiktok",
    });

    await markDeliveryFailed(delivery.id, "transient upstream error");
    await markDeliveryPublished(delivery.id, "tiktok-post-123");

    const found = await findDelivery(postId, "tiktok");
    expect(found?.status).toBe("published");
    expect(found?.platformPostId).toBe("tiktok-post-123");
    expect(found?.publishedAt).toBeInstanceOf(Date);
  });

  it("fails permanently when the parent post is gone", async () => {
    if (!available) return;

    const { accountId } = await seedPostChain();
    const { PermanentPostError } = await import("../utils/errors.js");

    await expect(
      ensureDelivery({
        postId: "00000000-0000-4000-8000-000000000000",
        socialAccountId: accountId,
        platform: "tiktok",
      }),
    ).rejects.toBeInstanceOf(PermanentPostError);
  });
});
