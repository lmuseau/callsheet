/**
 * Token refresh tests.
 *
 * Runs against a real PostgreSQL and a mocked Graph API, so the assertions that
 * matter can be made against stored state: that the ciphertext actually changed,
 * that the expiry moved, and that plaintext never lands in the column.
 */

import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applyTestEnv,
  setupTestDatabase,
  skipMessage,
  teardownTestDatabase,
  truncateAll,
  type TestDatabase,
} from "../db/testing.js";

applyTestEnv();

const { runTokenRefresh, REFRESH_THRESHOLDS, TOKEN_REFRESH_CRON } = await import(
  "./tokenRefreshJob.js"
);
const { saveSocialAccount, getDecryptedAccountTokens, listAccountsNeedingRefresh } = await import(
  "../services/accountRepository.js"
);
const { socialAccounts, users } = await import("../db/schema.js");
const { eq } = await import("drizzle-orm");

const GRAPH = "https://graph.facebook.com/v25.0";
const OLD_USER_TOKEN = "EAAoldUserToken";
const NEW_USER_TOKEN = "EAAnewUserToken";
const OLD_PAGE_TOKEN = "EAAoldPageToken";
const NEW_PAGE_TOKEN = "EAAnewPageToken";

const DAY_MS = 24 * 60 * 60 * 1000;

const server = setupServer();
let db: TestDatabase;
let available = false;

beforeAll(async () => {
  server.listen({ onUnhandledRequest: "error" });
  const handle = await setupTestDatabase();
  if (handle.available) {
    db = handle.db;
    available = true;
  } else {
    console.warn(skipMessage(handle.reason));
  }
});

afterAll(async () => {
  server.close();
  await teardownTestDatabase();
});

afterEach(() => server.resetHandlers());

beforeEach(async () => {
  if (available) await truncateAll();
});

/** Meta's happy path: re-exchange, then re-derive Page tokens. */
function mockMetaRefresh(igId = "ig_1"): void {
  server.use(
    http.get(`${GRAPH}/oauth/access_token`, ({ request }) => {
      const url = new URL(request.url);
      expect(url.searchParams.get("grant_type")).toBe("fb_exchange_token");
      expect(url.searchParams.get("fb_exchange_token")).toBe(OLD_USER_TOKEN);
      return HttpResponse.json({ access_token: NEW_USER_TOKEN, expires_in: 60 * DAY_MS / 1000 });
    }),
    http.get(`${GRAPH}/me/accounts`, () =>
      HttpResponse.json({
        data: [
          {
            id: "page_1",
            name: "My Page",
            access_token: NEW_PAGE_TOKEN,
            instagram_business_account: { id: igId, username: "handle" },
          },
        ],
      }),
    ),
  );
}

async function seedAccount(expiresInMs: number, platform: "instagram" | "facebook" = "instagram") {
  const [user] = await db
    .insert(users)
    .values({ email: `refresh-${Date.now().toString()}-${Math.random().toString()}@test.local` })
    .returning({ id: users.id });

  return saveSocialAccount({
    userId: user!.id,
    platform,
    platformAccountId: platform === "instagram" ? "ig_1" : "page_1",
    accountName: "before",
    accessToken: OLD_PAGE_TOKEN,
    refreshToken: OLD_USER_TOKEN,
    tokenExpiresAt: new Date(Date.now() + expiresInMs),
  });
}

describe("scheduling", () => {
  it("runs daily, not hourly — Meta tokens live ~60 days", () => {
    expect(TOKEN_REFRESH_CRON).toBe("0 3 * * *");
  });

  it("uses a 7-day window for both Meta platforms", () => {
    expect(REFRESH_THRESHOLDS.instagram).toBe(7 * DAY_MS);
    expect(REFRESH_THRESHOLDS.facebook).toBe(7 * DAY_MS);
  });
});

describe("selection", () => {
  it("selects accounts inside the window and ignores ones outside it", async () => {
    if (!available) return;

    await seedAccount(3 * DAY_MS);
    const due = await listAccountsNeedingRefresh(REFRESH_THRESHOLDS);
    expect(due).toHaveLength(1);

    await truncateAll();
    await seedAccount(30 * DAY_MS);
    expect(await listAccountsNeedingRefresh(REFRESH_THRESHOLDS)).toHaveLength(0);
  });

  it("ignores accounts with no expiry — nothing to renew", async () => {
    if (!available) return;

    const [user] = await db
      .insert(users)
      .values({ email: "noexpiry@test.local" })
      .returning({ id: users.id });

    await saveSocialAccount({
      userId: user!.id,
      platform: "instagram",
      platformAccountId: "ig_1",
      accessToken: OLD_PAGE_TOKEN,
      tokenExpiresAt: null,
    });

    expect(await listAccountsNeedingRefresh(REFRESH_THRESHOLDS)).toHaveLength(0);
  });
});

describe("refresh", () => {
  it("re-exchanges the user token and re-derives the Page token", async () => {
    if (!available) return;

    const account = await seedAccount(3 * DAY_MS);
    mockMetaRefresh();

    const result = await runTokenRefresh();
    expect(result).toMatchObject({ scanned: 1, refreshed: 1, failed: 0 });

    const after = await getDecryptedAccountTokens(account.id);
    // The Page token is what publishes; the user token is what gets re-exchanged.
    expect(after.accessToken).toBe(NEW_PAGE_TOKEN);
    expect(after.refreshToken).toBe(NEW_USER_TOKEN);
  });

  it("moves the expiry out and keeps the same row", async () => {
    if (!available) return;

    const account = await seedAccount(3 * DAY_MS);
    mockMetaRefresh();
    await runTokenRefresh();

    const after = await getDecryptedAccountTokens(account.id);
    expect(after.socialAccountId).toBe(account.id);
    expect(after.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 50 * DAY_MS);
    expect(after.isExpired).toBe(false);
  });

  it("stores only ciphertext — the new token never lands in plaintext", async () => {
    if (!available) return;

    const account = await seedAccount(3 * DAY_MS);
    mockMetaRefresh();

    const [before] = await db
      .select({ token: socialAccounts.encryptedAccessToken })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, account.id));

    await runTokenRefresh();

    const [after] = await db
      .select({ token: socialAccounts.encryptedAccessToken })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, account.id));

    expect(after!.token).not.toBe(before!.token);
    expect(after!.token).toMatch(/^v1\./);
    expect(after!.token).not.toContain(NEW_PAGE_TOKEN);
    expect(after!.token).not.toContain(NEW_USER_TOKEN);
  });

  it("refreshes Facebook too — its Page token never expires, but the user token behind it does", async () => {
    if (!available) return;

    // Letting the stored user token lapse would leave no way to re-derive a
    // Page token if one is later invalidated.
    const account = await seedAccount(3 * DAY_MS, "facebook");
    server.use(
      http.get(`${GRAPH}/oauth/access_token`, () =>
        HttpResponse.json({ access_token: NEW_USER_TOKEN, expires_in: 60 * DAY_MS / 1000 }),
      ),
      http.get(`${GRAPH}/me/accounts`, () =>
        HttpResponse.json({
          data: [{ id: "page_1", name: "My Page", access_token: NEW_PAGE_TOKEN }],
        }),
      ),
    );

    const result = await runTokenRefresh();
    expect(result).toMatchObject({ scanned: 1, refreshed: 1, failed: 0 });

    const after = await getDecryptedAccountTokens(account.id);
    expect(after.refreshToken).toBe(NEW_USER_TOKEN);
  });
});

describe("failure handling", () => {
  it("marks an account needing reconnection without aborting the sweep", async () => {
    if (!available) return;

    const doomed = await seedAccount(2 * DAY_MS);
    await db
      .update(socialAccounts)
      .set({ platformAccountId: "ig_GONE" })
      .where(eq(socialAccounts.id, doomed.id));
    await seedAccount(3 * DAY_MS);

    mockMetaRefresh();

    // One account no longer resolves to a target; the other must still refresh.
    const result = await runTokenRefresh();

    expect(result.scanned).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.refreshed).toBe(1);
  });

  it("survives a Graph API outage and reports it", async () => {
    if (!available) return;

    await seedAccount(3 * DAY_MS);
    server.use(
      http.get(`${GRAPH}/oauth/access_token`, () =>
        HttpResponse.json({ error: { message: "down" } }, { status: 503 }),
      ),
    );

    const result = await runTokenRefresh();
    expect(result).toMatchObject({ failed: 1, refreshed: 0 });
  });

  it("fails an account with no stored user token rather than guessing", async () => {
    if (!available) return;

    const [user] = await db
      .insert(users)
      .values({ email: "norefresh@test.local" })
      .returning({ id: users.id });

    await saveSocialAccount({
      userId: user!.id,
      platform: "instagram",
      platformAccountId: "ig_1",
      accessToken: OLD_PAGE_TOKEN,
      refreshToken: null,
      tokenExpiresAt: new Date(Date.now() + 2 * DAY_MS),
    });

    const result = await runTokenRefresh();
    expect(result).toMatchObject({ failed: 1, refreshed: 0 });
  });
});
