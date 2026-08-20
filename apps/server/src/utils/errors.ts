/**
 * Application error taxonomy.
 *
 * Two properties drive everything downstream:
 *
 *   - `statusCode` / `expose` decide what the HTTP layer returns. Errors that are
 *     not `expose`d surface as a generic message; only their internals are logged.
 *     This is what keeps storage internals and crypto failures out of responses.
 *
 *   - `retryable` decides what the job layer does. BullMQ retries by default, so
 *     the interesting signal is the *negative* one: a revoked token or a deleted
 *     video will fail identically on all five attempts, and marking it permanent
 *     turns an hour of pointless backoff into an immediate, actionable failure.
 */

export interface AppErrorOptions {
  readonly cause?: unknown;
  /** Structured fields attached to logs. Must never contain secrets. */
  readonly context?: Readonly<Record<string, unknown>>;
}

export abstract class AppError extends Error {
  /** Stable machine-readable code. Safe to return to clients and match on. */
  abstract readonly code: string;
  /** HTTP status used when this error reaches the API error middleware. */
  abstract readonly statusCode: number;
  /** Whether `message` is safe to return to a client verbatim. */
  readonly expose: boolean = false;
  /** Whether retrying the same operation could plausibly succeed. */
  readonly retryable: boolean = false;

  readonly context: Readonly<Record<string, unknown>>;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.context = options.context ?? {};
    Error.captureStackTrace?.(this, new.target);
  }

  /** Log-safe representation. Deliberately excludes the stack. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      retryable: this.retryable,
      ...this.context,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

/** Invalid or missing environment configuration. Always fatal at boot. */
export class ConfigError extends AppError {
  readonly code = "CONFIG_INVALID";
  readonly statusCode = 500;
}

/** `ENCRYPTION_KEY` is missing or malformed. Never includes the key itself. */
export class EncryptionConfigError extends AppError {
  readonly code = "ENCRYPTION_KEY_INVALID";
  readonly statusCode = 500;
}

/* -------------------------------------------------------------------------- */
/* Crypto                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A token could not be decrypted.
 *
 * Intentionally opaque: wrong key, tampered ciphertext, wrong AAD and malformed
 * payload all produce this same error with the same message. Reporting *which*
 * one failed hands an attacker an oracle.
 */
export class TokenDecryptionError extends AppError {
  readonly code = "TOKEN_DECRYPTION_FAILED";
  readonly statusCode = 500;
}

/* -------------------------------------------------------------------------- */
/* Request / input                                                            */
/* -------------------------------------------------------------------------- */

export class ValidationError extends AppError {
  readonly code = "VALIDATION_FAILED";
  readonly statusCode = 400;
  override readonly expose = true;
}

/** Upload rejected before a presigned URL was issued. */
export class InvalidUploadError extends AppError {
  readonly code = "INVALID_UPLOAD";
  readonly statusCode = 400;
  override readonly expose = true;
}

export class NotFoundError extends AppError {
  readonly code = "NOT_FOUND";
  readonly statusCode = 404;
  override readonly expose = true;
}

export class UnauthorizedError extends AppError {
  readonly code = "UNAUTHORIZED";
  readonly statusCode = 401;
  override readonly expose = true;
}

/* -------------------------------------------------------------------------- */
/* Downstream services                                                        */
/* -------------------------------------------------------------------------- */

/** An R2/S3 operation failed. Wraps the SDK error as `cause`. */
export class StorageError extends AppError {
  readonly code = "STORAGE_ERROR";
  readonly statusCode = 502;
  override readonly retryable = true;
}

/** A Phase 2 seam that is deliberately not implemented yet. */
export class NotImplementedError extends AppError {
  readonly code = "NOT_IMPLEMENTED";
  readonly statusCode = 501;
}

/* -------------------------------------------------------------------------- */
/* Publishing pipeline                                                        */
/* -------------------------------------------------------------------------- */

/** Transient publish failure — rate limit, 5xx, network. Let BullMQ back off. */
export class RetryablePostError extends AppError {
  readonly code = "POST_RETRYABLE";
  readonly statusCode = 503;
  override readonly retryable = true;
}

/**
 * Permanent publish failure — revoked token, deleted media, rejected caption.
 * The worker converts this into BullMQ's `UnrecoverableError` so no attempts
 * are wasted.
 */
export class PermanentPostError extends AppError {
  readonly code = "POST_PERMANENT";
  readonly statusCode = 422;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/**
 * Narrow an `unknown` from a `catch` block to an Error without losing the value.
 * Non-Error throws (strings, objects) get wrapped rather than stringified away.
 */
export function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : JSON.stringify(value), { cause: value });
}
