/**
 * Shared HTTP client for platform APIs.
 *
 * The valuable part here is not the fetching — it is the classification. BullMQ
 * decides whether to retry based on the error type we throw, so getting this
 * wrong is expensive in both directions: retrying a revoked token burns an hour
 * of exponential backoff and tells the user nothing, while giving up on a 503
 * silently drops a scheduled post.
 *
 * Redaction is the other job. Meta echoes request parameters back in error
 * payloads, so an access token can arrive inside an error body and end up in a
 * log line or a delivery row unless it is stripped on the way through.
 */

import { PermanentPostError, RetryablePostError, toError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("dispatchers:http");

/** A hung socket must not hold a BullMQ lock (120s) open. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Floor for a rate-limit retry.
 *
 * Instagram's publishing limit is 100 posts per rolling 24 hours. Retrying that
 * in 15 seconds just burns another attempt against the same wall, so a 429 waits
 * minutes rather than seconds even when the platform sends no Retry-After.
 */
const RATE_LIMIT_FALLBACK_MS = 5 * 60_000;

const MAX_RETRY_AFTER_MS = 60 * 60_000;

/** Keys whose values must never reach a log line, an error, or the database. */
const SENSITIVE_KEYS = new Set([
  "access_token",
  "accesstoken",
  "client_secret",
  "clientsecret",
  "refresh_token",
  "refreshtoken",
  "authorization",
  "code",
  "code_verifier",
  "input_token",
  "fb_exchange_token",
]);

export interface PlatformRequest {
  readonly url: string;
  readonly method?: "GET" | "POST";
  /** Serialised as JSON unless `form` is set. */
  readonly body?: Record<string, unknown>;
  /** Send as application/x-www-form-urlencoded instead of JSON. */
  readonly form?: Record<string, string>;
  readonly accessToken?: string;
  readonly timeoutMs?: number;
  /** Included in errors and logs for context. Must not contain secrets. */
  readonly context?: Readonly<Record<string, unknown>>;
}

/** Meta's standard error envelope. */
interface PlatformErrorBody {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    error_user_msg?: string;
  };
  /** TikTok's shape, kept so the same classifier serves it when it lands. */
  error_code?: string;
  message?: string;
}

/**
 * Recursively strips sensitive values.
 *
 * Used on anything derived from a response body before it is logged or attached
 * to an error.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

  const output: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? "[redacted]" : redact(entry, depth + 1);
  }

  return output;
}

/** Also strip tokens that arrive embedded in a URL query string. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) parsed.searchParams.set(key, "[redacted]");
    }
    return parsed.toString();
  } catch {
    return "[unparseable url]";
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
  }

  return undefined;
}

/** Human-readable summary of a platform error, with no secrets in it. */
function describe(status: number, body: PlatformErrorBody | undefined): string {
  const meta = body?.error;
  const detail =
    meta?.error_user_msg ??
    meta?.message ??
    body?.message ??
    body?.error_code ??
    "no detail provided";
  const code = meta?.code !== undefined ? ` (code ${String(meta.code)})` : "";
  return `HTTP ${String(status)}${code}: ${detail}`;
}

/**
 * Turns an HTTP failure into the error type BullMQ needs.
 *
 * The split is about whether a later attempt could plausibly differ:
 *   - 429 and 5xx and network faults are transient by nature.
 *   - 401/403 mean a revoked token or a permission the app has not been granted.
 *     Those are identical on attempt five, so failing now gives the user an
 *     actionable message hours earlier.
 *   - 400/422 mean the request or the media itself was rejected. Same reasoning.
 */
function classify(
  status: number,
  body: PlatformErrorBody | undefined,
  retryAfterMs: number | undefined,
  context: Readonly<Record<string, unknown>>,
): Error {
  const message = describe(status, body);
  const details = { ...context, status, ...(body === undefined ? {} : { body: redact(body) }) };

  if (status === 429) {
    return new RetryablePostError(`Rate limited — ${message}`, {
      context: { ...details, retryAfterMs: retryAfterMs ?? RATE_LIMIT_FALLBACK_MS },
    });
  }

  if (status >= 500) {
    return new RetryablePostError(`Platform error — ${message}`, { context: details });
  }

  if (status === 401 || status === 403) {
    return new PermanentPostError(
      `Not authorised — ${message}. The account may need reconnecting, or the app may lack a reviewed permission.`,
      { context: details },
    );
  }

  if (status === 400 || status === 404 || status === 422) {
    return new PermanentPostError(`Rejected — ${message}`, { context: details });
  }

  // Anything unrecognised is treated as transient: an unexpected status is more
  // often an edge in the platform than a permanent condition, and a wrong retry
  // is cheaper than a wrongly-discarded post.
  return new RetryablePostError(`Unexpected response — ${message}`, { context: details });
}

/**
 * Performs one platform API call.
 *
 * @throws {RetryablePostError} Transient failures — 429, 5xx, network, timeout.
 * @throws {PermanentPostError} 401/403/400/404/422.
 */
export async function platformFetch<T>(request: PlatformRequest): Promise<T> {
  const method = request.method ?? "GET";
  const context = request.context ?? {};

  const headers: Record<string, string> = {};
  if (request.accessToken !== undefined) {
    headers["Authorization"] = `Bearer ${request.accessToken}`;
  }

  let payload: string | undefined;

  if (request.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(request.form).toString();
  } else if (request.body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(request.body);
  }

  let response: Response;

  try {
    response = await fetch(request.url, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (cause) {
    const error = toError(cause);
    // Network faults and timeouts are transient by definition.
    throw new RetryablePostError(`Request to the platform failed: ${error.message}`, {
      cause: error,
      context: { ...context, url: redactUrl(request.url) },
    });
  }

  const text = await response.text();
  let parsed: unknown;

  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    throw classify(response.status, parsed as PlatformErrorBody | undefined, retryAfterMs, {
      ...context,
      url: redactUrl(request.url),
    });
  }

  if (parsed === undefined) {
    throw new RetryablePostError("Platform returned a non-JSON response", {
      context: { ...context, url: redactUrl(request.url) },
    });
  }

  log.debug({ ...context, url: redactUrl(request.url), status: response.status }, "Platform call ok");

  return parsed as T;
}

export interface PollOptions<T> {
  /** Runs once per interval until it reports done. */
  readonly poll: () => Promise<T>;
  /** Terminal success. */
  readonly isDone: (value: T) => boolean;
  /** Terminal failure — returns the reason to report. */
  readonly isFailed: (value: T) => string | null;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly context?: Readonly<Record<string, unknown>>;
}

/**
 * Polls until done, failed, or out of time.
 *
 * A timeout is deliberately retryable: the platform is usually still processing,
 * and BullMQ's backoff is a better place to wait than a worker slot held open.
 *
 * Callers must treat statuses they do not recognise as "keep waiting" rather
 * than as success — reporting a publish that never happened is the worst
 * outcome available here.
 */
export async function pollUntilComplete<T>(options: PollOptions<T>): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const context = options.context ?? {};

  for (;;) {
    const value = await options.poll();

    const failure = options.isFailed(value);
    if (failure !== null) {
      throw new PermanentPostError(failure, { context });
    }

    if (options.isDone(value)) return value;

    if (Date.now() + options.intervalMs >= deadline) {
      throw new RetryablePostError(
        "The platform did not finish processing the video in time. It may still complete; this will be retried.",
        { context },
      );
    }

    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
}

export { RATE_LIMIT_FALLBACK_MS, DEFAULT_TIMEOUT_MS };
