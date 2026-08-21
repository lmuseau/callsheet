/**
 * OAuth state tests.
 *
 * State is the only thing standing between a leaked callback URL and an attacker
 * attaching their social account to someone else's Callsheet user, so the
 * single-use and binding properties are worth pinning down explicitly.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { applyTestEnv } = await import("../../db/testing.js");
applyTestEnv();

const { createOAuthState, consumeOAuthState, generateState, closeOAuthStateStore } = await import(
  "./oauthState.js"
);
const { UnauthorizedError } = await import("../../utils/errors.js");

let available = true;

// Probed once, not per test: a per-test probe against an unreachable Redis
// burns the hook timeout on every case instead of failing fast. Mirrors the
// database harness — skip locally so `pnpm test` works with Docker down, but
// fail loudly in CI, where a silently skipped security test is worse than none.
beforeAll(async () => {
  try {
    await createOAuthState("probe", "meta");
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);

    if (process.env["CI"] !== undefined && process.env["CI"] !== "") {
      throw new Error(`OAuth state tests require Redis, and CI has none: ${reason}`, { cause });
    }

    available = false;
    console.warn(`Skipping OAuth state tests — Redis unreachable (${reason}). Run \`pnpm db:up\`.`);
  }
}, 15_000);

afterAll(async () => {
  await closeOAuthStateStore();
});

describe("generateState", () => {
  it("produces unguessable, unique values", () => {
    const values = new Set(Array.from({ length: 200 }, () => generateState()));
    expect(values.size).toBe(200);
    // 32 bytes base64url.
    expect([...values][0]!.length).toBeGreaterThanOrEqual(43);
  });
});

describe("consumeOAuthState", () => {
  it("round-trips the bound userId", async () => {
    if (!available) return;

    const state = await createOAuthState("user_42", "meta");
    const payload = await consumeOAuthState(state, "meta");

    expect(payload.userId).toBe("user_42");
    expect(payload.platform).toBe("meta");
  });

  it("is single-use — a replayed callback is rejected", async () => {
    if (!available) return;

    const state = await createOAuthState("user_42", "meta");
    await consumeOAuthState(state, "meta");

    await expect(consumeOAuthState(state, "meta")).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("rejects an unknown state", async () => {
    if (!available) return;
    await expect(consumeOAuthState("never-issued", "meta")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
  });

  it("rejects an empty state", async () => {
    if (!available) return;
    await expect(consumeOAuthState("", "meta")).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("refuses to redeem a state at a different provider", async () => {
    if (!available) return;

    const state = await createOAuthState("user_42", "meta");
    await expect(consumeOAuthState(state, "tiktok")).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("reports every rejection identically, giving no oracle", async () => {
    if (!available) return;

    const used = await createOAuthState("user_42", "meta");
    await consumeOAuthState(used, "meta");
    const wrongPlatform = await createOAuthState("user_42", "meta");

    const messages = await Promise.all(
      [
        consumeOAuthState(used, "meta").catch((e: Error) => e.message),
        consumeOAuthState("never-issued", "meta").catch((e: Error) => e.message),
        consumeOAuthState(wrongPlatform, "tiktok").catch((e: Error) => e.message),
      ],
    );

    expect(new Set(messages).size).toBe(1);
  });
});
