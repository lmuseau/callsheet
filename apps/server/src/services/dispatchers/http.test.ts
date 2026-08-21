/**
 * HTTP classification tests.
 *
 * These assert the ERROR TYPE, not merely that something threw. The type is what
 * BullMQ uses to decide between backing off and giving up, so a test that only
 * checks "it threw" would pass while the retry behaviour was completely wrong.
 */

import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// http.ts pulls in the logger, which validates env at import time. Reuse the
// existing harness rather than duplicating the variable list.
const { applyTestEnv } = await import("../../db/testing.js");
applyTestEnv();

const { platformFetch, pollUntilComplete, redact, redactUrl } = await import("./http.js");
const { PermanentPostError, RetryablePostError } = await import("../../utils/errors.js");

const BASE = "https://platform.test";
const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

function respondWith(
  status: number,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): void {
  server.use(
    http.all(`${BASE}/*`, () =>
      HttpResponse.json(body, { status, ...(headers === undefined ? {} : { headers }) }),
    ),
  );
}

describe("classification", () => {
  it("returns parsed JSON on success", async () => {
    respondWith(200, { id: "abc" });
    await expect(platformFetch<{ id: string }>({ url: `${BASE}/ok` })).resolves.toEqual({
      id: "abc",
    });
  });

  it("treats 429 as retryable so BullMQ backs off", async () => {
    respondWith(429, { error: { message: "rate limited", code: 4 } });
    const error = await platformFetch({ url: `${BASE}/x` }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RetryablePostError);
    expect((error as InstanceType<typeof RetryablePostError>).retryable).toBe(true);
  });

  it("honours Retry-After on a 429", async () => {
    respondWith(429, { error: { message: "slow down" } }, { "retry-after": "120" });
    const error = await platformFetch({ url: `${BASE}/x` }).catch((e: unknown) => e);

    expect((error as InstanceType<typeof RetryablePostError>).context["retryAfterMs"]).toBe(120_000);
  });

  it("falls back to minutes, not seconds, when a 429 omits Retry-After", async () => {
    // Instagram's cap is 100 posts per rolling 24h; retrying in 15s is pointless.
    respondWith(429, { error: { message: "rate limited" } });
    const error = await platformFetch({ url: `${BASE}/x` }).catch((e: unknown) => e);

    expect(
      (error as InstanceType<typeof RetryablePostError>).context["retryAfterMs"],
    ).toBeGreaterThanOrEqual(60_000);
  });

  it.each([500, 502, 503])("treats %i as retryable", async (status) => {
    respondWith(status, { error: { message: "upstream" } });
    await expect(platformFetch({ url: `${BASE}/x` })).rejects.toBeInstanceOf(RetryablePostError);
  });

  it.each([401, 403])("treats %i as permanent — retrying a revoked token is waste", async (status) => {
    respondWith(status, { error: { message: "invalid token", code: 190 } });
    const error = await platformFetch({ url: `${BASE}/x` }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PermanentPostError);
    expect((error as InstanceType<typeof PermanentPostError>).retryable).toBe(false);
  });

  it.each([400, 404, 422])("treats %i as permanent", async (status) => {
    respondWith(status, { error: { message: "rejected media" } });
    await expect(platformFetch({ url: `${BASE}/x` })).rejects.toBeInstanceOf(PermanentPostError);
  });

  it("treats an unrecognised status as retryable rather than dropping the post", async () => {
    respondWith(418, { error: { message: "teapot" } });
    await expect(platformFetch({ url: `${BASE}/x` })).rejects.toBeInstanceOf(RetryablePostError);
  });

  it("treats a network failure as retryable", async () => {
    server.use(http.all(`${BASE}/*`, () => HttpResponse.error()));
    await expect(platformFetch({ url: `${BASE}/x` })).rejects.toBeInstanceOf(RetryablePostError);
  });

  it("surfaces the platform's user-facing message", async () => {
    respondWith(400, { error: { error_user_msg: "Video is too long", code: 100 } });
    await expect(platformFetch({ url: `${BASE}/x` })).rejects.toThrow(/Video is too long/);
  });
});

describe("request construction", () => {
  it("sends a bearer token and JSON body", async () => {
    let seenAuth: string | null = null;
    let seenBody: unknown;

    server.use(
      http.post(`${BASE}/x`, async ({ request }) => {
        seenAuth = request.headers.get("authorization");
        seenBody = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );

    await platformFetch({
      url: `${BASE}/x`,
      method: "POST",
      accessToken: "EAAtoken",
      body: { a: 1 },
    });

    expect(seenAuth).toBe("Bearer EAAtoken");
    expect(seenBody).toEqual({ a: 1 });
  });

  it("form-encodes when asked", async () => {
    let contentType: string | null = null;
    let raw = "";

    server.use(
      http.post(`${BASE}/x`, async ({ request }) => {
        contentType = request.headers.get("content-type");
        raw = await request.text();
        return HttpResponse.json({ ok: true });
      }),
    );

    await platformFetch({ url: `${BASE}/x`, method: "POST", form: { a: "1", b: "two" } });

    expect(contentType).toBe("application/x-www-form-urlencoded");
    expect(raw).toBe("a=1&b=two");
  });
});

describe("secret redaction", () => {
  it("strips sensitive keys at every depth", () => {
    const redacted = redact({
      access_token: "EAAsecret",
      nested: { refresh_token: "rt", client_secret: "cs", safe: "keep" },
      list: [{ code: "abc" }],
    }) as Record<string, unknown>;

    expect(JSON.stringify(redacted)).not.toContain("EAAsecret");
    expect(JSON.stringify(redacted)).not.toContain("cs");
    expect(JSON.stringify(redacted)).toContain("keep");
  });

  it("strips tokens from a URL query string", () => {
    const url = redactUrl(`${BASE}/x?access_token=EAAsecret&fields=id`);
    expect(url).not.toContain("EAAsecret");
    expect(url).toContain("fields=id");
  });

  it("keeps tokens out of thrown errors even when the platform echoes them", async () => {
    // Meta echoes request parameters back in error payloads.
    respondWith(400, { error: { message: "bad" }, access_token: "EAAleaked" });
    const error = await platformFetch({
      url: `${BASE}/x?access_token=EAAleaked`,
      accessToken: "EAAleaked",
    }).catch((e: unknown) => e);

    expect(JSON.stringify((error as InstanceType<typeof PermanentPostError>).toJSON())).not.toContain(
      "EAAleaked",
    );
  });
});

describe("pollUntilComplete", () => {
  it("returns once done", async () => {
    let calls = 0;
    const result = await pollUntilComplete<{ n: number }>({
      poll: () => {
        calls += 1;
        return Promise.resolve({ n: calls });
      },
      isDone: (v) => v.n >= 3,
      isFailed: () => null,
      intervalMs: 1,
      timeoutMs: 1_000,
    });

    expect(result.n).toBe(3);
  });

  it("raises a permanent error on a terminal failure", async () => {
    await expect(
      pollUntilComplete<{ s: string }>({
        poll: () => Promise.resolve({ s: "ERROR" }),
        isDone: () => false,
        isFailed: (v) => (v.s === "ERROR" ? "processing failed" : null),
        intervalMs: 1,
        timeoutMs: 1_000,
      }),
    ).rejects.toBeInstanceOf(PermanentPostError);
  });

  it("raises a retryable error on timeout — the platform may still finish", async () => {
    await expect(
      pollUntilComplete<{ s: string }>({
        poll: () => Promise.resolve({ s: "IN_PROGRESS" }),
        isDone: () => false,
        isFailed: () => null,
        intervalMs: 5,
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(RetryablePostError);
  });
});
