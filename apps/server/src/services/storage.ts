/**
 * Cloudflare R2 object storage.
 *
 * Videos never pass through this server. The browser asks for a presigned URL,
 * PUTs the bytes straight to R2, and hands us back only an object key. On a free
 * tier that is not an optimisation — a 500MB upload through a 512MB dyno is a
 * crash, and R2's zero egress fee is the reason the whole design costs $0/mo.
 *
 * R2 is S3-compatible, so this is the AWS SDK pointed at an R2 endpoint. The
 * compatibility is good but not total; the deviations are commented inline.
 */

import { randomUUID } from "node:crypto";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { env } from "../config/env.js";
import { InvalidUploadError, StorageError, toError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("services:storage");

/**
 * Content types we accept for upload.
 *
 * Checked before signing, so an unsupported file is rejected without ever
 * occupying R2 storage. `video/quicktime` is here because iOS Safari reports
 * `.mov` for camera-roll video even when the container is MP4-compatible.
 */
const ALLOWED_UPLOAD_CONTENT_TYPES = ["video/mp4", "video/quicktime"] as const;

export type UploadContentType = (typeof ALLOWED_UPLOAD_CONTENT_TYPES)[number];

/** R2 caps presigned URL lifetime at 7 days. */
const MAX_PRESIGN_EXPIRY_SECONDS = 604_800;

const s3Config: S3ClientConfig = {
  // R2 has no regions, but the SDK's signer requires a value.
  region: "auto",
  endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },

  // Do not remove these two.
  //
  // Since v3.729 the SDK computes a CRC32 checksum on every request by default,
  // which puts `x-amz-checksum-crc32` and `x-amz-sdk-checksum-algorithm` into
  // the presigned signature. A browser doing a plain `fetch(url, {method:"PUT"})`
  // sends neither header, so R2 rejects every upload with
  // `403 SignatureDoesNotMatch` — and the failure only ever appears in the
  // browser, never in this server's logs.
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
};

/**
 * Shared client. Reused deliberately: it pools connections, and cold-start cost
 * on a free-tier host is paid per client, not per request.
 */
const s3Client = new S3Client(s3Config);

export interface PresignUploadInput {
  /** Owner of the upload. Scopes the object key. */
  readonly userId: string;
  /** Client-supplied filename. Used only to log intent — never to build the key. */
  readonly filename: string;
  /** MIME type the browser will send. Becomes part of the signature. */
  readonly contentType: string;
  /** Exact byte length the browser will send. Becomes part of the signature. */
  readonly contentLength: number;
  /** Override the default URL lifetime. Clamped to R2's 7-day maximum. */
  readonly expiresInSeconds?: number;
}

export interface PresignedUpload {
  /** Presigned PUT URL. Treat as a credential: never log it, never persist it. */
  readonly uploadUrl: string;
  /** Stable key for the object. This is what gets stored in Postgres. */
  readonly objectKey: string;
  /** When `uploadUrl` stops working, as an ISO-8601 string. */
  readonly expiresAt: string;
  /**
   * Headers the client MUST send with the PUT, exactly as given.
   *
   * These values are part of the signature. A mismatched `Content-Type` is the
   * single most common cause of a 403 on upload, so the contract is returned
   * explicitly rather than left for the frontend to infer.
   */
  readonly requiredHeaders: Readonly<Record<string, string>>;
}

export interface ObjectMetadata {
  readonly objectKey: string;
  readonly contentLength: number;
  readonly contentType: string | undefined;
  readonly etag: string | undefined;
  readonly lastModified: Date | undefined;
}

function isAllowedContentType(value: string): value is UploadContentType {
  return (ALLOWED_UPLOAD_CONTENT_TYPES as readonly string[]).includes(value);
}

function clampExpiry(requested: number | undefined): number {
  const value = requested ?? env.PRESIGN_EXPIRY_SECONDS;
  return Math.min(Math.max(Math.floor(value), 1), MAX_PRESIGN_EXPIRY_SECONDS);
}

/**
 * Builds the object key.
 *
 * The client filename is discarded entirely — it is attacker-controlled and a
 * source of path traversal, collisions and encoding bugs. The `userId` prefix
 * lets us authorise by prefix later; the date segments let R2 lifecycle rules
 * expire old media without a scan.
 */
function buildObjectKey(userId: string, contentType: UploadContentType): string {
  const now = new Date();
  const year = String(now.getUTCFullYear());
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const extension = contentType === "video/quicktime" ? "mov" : "mp4";

  return `uploads/${encodeURIComponent(userId)}/${year}/${month}/${randomUUID()}.${extension}`;
}

function wrapStorageError(operation: string, objectKey: string, cause: unknown): StorageError {
  const error = toError(cause);
  log.error({ operation, objectKey, err: error }, "R2 operation failed");
  return new StorageError(`R2 ${operation} failed`, {
    cause: error,
    context: { operation, objectKey },
  });
}

function isNotFound(cause: unknown): boolean {
  const candidate = cause as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.$metadata?.httpStatusCode === 404 ||
    candidate.name === "NotFound" ||
    candidate.name === "NoSuchKey"
  );
}

/**
 * Issues a presigned PUT URL for a direct browser upload.
 *
 * Validation happens before signing, so a rejected upload costs nothing and
 * never reaches R2.
 *
 * @throws {InvalidUploadError} Unsupported content type or size.
 * @throws {StorageError} If signing itself fails.
 */
export async function generatePresignedUploadUrl(
  input: PresignUploadInput,
): Promise<PresignedUpload> {
  const { userId, filename, contentType, contentLength } = input;

  if (!isAllowedContentType(contentType)) {
    throw new InvalidUploadError(
      `Unsupported content type "${contentType}". Allowed: ${ALLOWED_UPLOAD_CONTENT_TYPES.join(", ")}`,
      { context: { contentType } },
    );
  }

  if (!Number.isInteger(contentLength) || contentLength <= 0) {
    throw new InvalidUploadError("contentLength must be a positive integer number of bytes", {
      context: { contentLength },
    });
  }

  if (contentLength > env.MAX_UPLOAD_BYTES) {
    throw new InvalidUploadError(
      `File is ${String(contentLength)} bytes, which exceeds the ${String(env.MAX_UPLOAD_BYTES)} byte limit`,
      { context: { contentLength, maxUploadBytes: env.MAX_UPLOAD_BYTES } },
    );
  }

  const objectKey = buildObjectKey(userId, contentType);
  const expiresIn = clampExpiry(input.expiresInSeconds);

  try {
    const command = new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: objectKey,
      ContentType: contentType,
      ContentLength: contentLength,
    });

    // `signableHeaders` is not optional here. Setting ContentType on the command
    // alone is NOT enough — the presigner drops it from the signature, and the
    // resulting URL happily accepts any content type. Naming both headers pins
    // the URL to exactly the file shape we validated, so a leaked URL cannot be
    // used to upload something larger, or something that is not a video.
    const uploadUrl = await getSignedUrl(s3Client, command, {
      expiresIn,
      signableHeaders: new Set(["content-length", "content-type"]),
    });

    log.info(
      { objectKey, contentType, contentLength, expiresIn, filename },
      "Issued presigned upload URL",
    );

    return {
      uploadUrl,
      objectKey,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      requiredHeaders: {
        "Content-Type": contentType,
        "Content-Length": String(contentLength),
      },
    };
  } catch (cause) {
    throw wrapStorageError("presign upload", objectKey, cause);
  }
}

/**
 * Issues a short-lived presigned GET URL.
 *
 * Required by the publish pipeline, not a convenience: TikTok's `PULL_FROM_URL`
 * and Meta's `file_url` both fetch the video themselves, so the bucket can stay
 * private and still be readable by the platforms for the length of one publish.
 *
 * @throws {StorageError}
 */
export async function generatePresignedDownloadUrl(
  objectKey: string,
  expiresInSeconds?: number,
): Promise<{ downloadUrl: string; expiresAt: string }> {
  const expiresIn = clampExpiry(expiresInSeconds);

  try {
    const command = new GetObjectCommand({ Bucket: env.R2_BUCKET, Key: objectKey });
    const downloadUrl = await getSignedUrl(s3Client, command, { expiresIn });

    return {
      downloadUrl,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  } catch (cause) {
    throw wrapStorageError("presign download", objectKey, cause);
  }
}

/**
 * Reads object metadata.
 *
 * @returns `null` when the object does not exist — a missing object is an
 *   expected outcome when validating an upload the client claims to have
 *   finished, not an exceptional one.
 * @throws {StorageError} For any other failure.
 */
export async function getObjectMetadata(objectKey: string): Promise<ObjectMetadata | null> {
  try {
    const response = await s3Client.send(
      new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: objectKey }),
    );

    return {
      objectKey,
      contentLength: response.ContentLength ?? 0,
      contentType: response.ContentType,
      etag: response.ETag,
      lastModified: response.LastModified,
    };
  } catch (cause) {
    if (isNotFound(cause)) {
      return null;
    }
    throw wrapStorageError("head object", objectKey, cause);
  }
}

/**
 * Deletes an object. Idempotent — deleting a missing key succeeds.
 *
 * @throws {StorageError}
 */
export async function deleteObject(objectKey: string): Promise<void> {
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: objectKey }));
    log.info({ objectKey }, "Deleted object");
  } catch (cause) {
    if (isNotFound(cause)) return;
    throw wrapStorageError("delete object", objectKey, cause);
  }
}

/**
 * Public URL for an object, when the bucket is served through r2.dev or a custom
 * domain. Returns `null` when `R2_PUBLIC_BASE_URL` is unset, i.e. the bucket is
 * private and callers must presign instead.
 */
export function getPublicUrl(objectKey: string): string | null {
  const base = env.R2_PUBLIC_BASE_URL;
  if (base === undefined || base.trim() === "") return null;
  return `${base.replace(/\/$/, "")}/${objectKey}`;
}

/** Closes the underlying HTTP handler. For graceful shutdown. */
export function closeStorageClient(): void {
  s3Client.destroy();
}

export { ALLOWED_UPLOAD_CONTENT_TYPES };
