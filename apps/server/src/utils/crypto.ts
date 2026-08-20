/**
 * AES-256-GCM encryption for OAuth tokens at rest.
 *
 * Every TikTok / Meta access and refresh token we store is encrypted with this
 * module before it reaches Postgres. A database dump — or a leaked Neon
 * connection string — should not be enough to post to a user's account.
 *
 * GCM (rather than CBC) is deliberate: it authenticates the ciphertext, so a
 * tampered or truncated token fails loudly at decrypt time instead of silently
 * decrypting to garbage that we then send to a platform API.
 *
 * Wire format:
 *
 *     v1.<iv>.<authTag>.<ciphertext>        (each segment base64url)
 *
 * The `v1` prefix is the seam for key rotation: a future `v2` can use a new key
 * while `decryptToken` still reads existing `v1` rows, so rotation becomes a
 * background re-encryption rather than a forced disconnect for every user.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { EncryptionConfigError, TokenDecryptionError } from "./errors.js";

const ALGORITHM = "aes-256-gcm";

/** AES-256 requires a 256-bit key. */
const KEY_BYTES = 32;

/**
 * 96-bit IV — the size GCM is specified for. Longer IVs are rehashed internally
 * and gain nothing; shorter ones weaken the construction.
 */
const IV_BYTES = 12;

/** Full-length 128-bit auth tag. Truncated tags weaken forgery resistance. */
const AUTH_TAG_BYTES = 16;

const VERSION = "v1";
const SEPARATOR = ".";
const SEGMENT_COUNT = 4;

const HEX_KEY_PATTERN = /^[0-9a-fA-F]+$/;

/**
 * Resolved once, then memoized. Read lazily rather than at module load so that
 * tests, migrations and CLI scripts can set the variable before first use — and
 * so importing this module can never crash a process that doesn't encrypt.
 */
let cachedKey: Buffer | undefined;

function resolveEncryptionKey(): Buffer {
  const raw = process.env["ENCRYPTION_KEY"];

  if (raw === undefined || raw.trim() === "") {
    throw new EncryptionConfigError(
      "ENCRYPTION_KEY is not set. Generate one with: openssl rand -hex 32",
    );
  }

  const hex = raw.trim();

  // Each failure names the actual problem — but never echoes the value, which
  // would put the key into logs and stack traces.
  if (!HEX_KEY_PATTERN.test(hex)) {
    throw new EncryptionConfigError(
      "ENCRYPTION_KEY must be hex-encoded (0-9, a-f). Generate one with: openssl rand -hex 32",
    );
  }

  if (hex.length !== KEY_BYTES * 2) {
    throw new EncryptionConfigError(
      `ENCRYPTION_KEY must be ${String(KEY_BYTES)} bytes (${String(KEY_BYTES * 2)} hex characters), ` +
        `received ${String(hex.length)} characters. Generate one with: openssl rand -hex 32`,
    );
  }

  return Buffer.from(hex, "hex");
}

function getEncryptionKey(): Buffer {
  cachedKey ??= resolveEncryptionKey();
  return cachedKey;
}

/**
 * Clears the memoized key.
 *
 * Only for tests that need to exercise different `ENCRYPTION_KEY` values in one
 * process. Not part of the runtime API.
 *
 * @internal
 */
export function resetEncryptionKeyCache(): void {
  cachedKey = undefined;
}

/**
 * Eagerly validates `ENCRYPTION_KEY` so a misconfigured deploy fails at startup
 * rather than on the first token write. Called from the env loader.
 *
 * @throws {EncryptionConfigError}
 */
export function assertEncryptionKeyIsValid(): void {
  getEncryptionKey();
}

/**
 * Encrypts a token for storage.
 *
 * @param plaintext - The token to encrypt. Must be a non-empty string.
 * @param aad - Optional additional authenticated data. Not encrypted, but bound
 *   to the ciphertext: decryption fails unless the exact same value is supplied.
 *   Pass something that identifies the row, e.g. `` `tiktok:${socialAccountId}` ``,
 *   so a ciphertext copied to a different account is rejected rather than
 *   silently reused.
 * @returns The `v1.<iv>.<tag>.<ciphertext>` payload, safe to store as text.
 *
 * @throws {EncryptionConfigError} If `ENCRYPTION_KEY` is missing or malformed.
 */
export function encryptToken(plaintext: string, aad?: string): string {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new TypeError("encryptToken requires a non-empty string");
  }

  const key = getEncryptionKey();
  // A fresh IV per call is mandatory. Reusing an IV under the same key breaks
  // GCM catastrophically — it leaks plaintext XOR and the auth key itself.
  const iv = randomBytes(IV_BYTES);

  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });

  if (aad !== undefined) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }

  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(SEPARATOR);
}

/**
 * Decrypts a token produced by {@link encryptToken}.
 *
 * @param payload - A `v1.<iv>.<tag>.<ciphertext>` string.
 * @param aad - Must match the value passed to `encryptToken` exactly, including
 *   being omitted if it was omitted there.
 * @returns The original token.
 *
 * @throws {EncryptionConfigError} If `ENCRYPTION_KEY` is missing or malformed.
 * @throws {TokenDecryptionError} For every other failure. The cause is attached
 *   for logging but the message is uniform by design — distinguishing "bad auth
 *   tag" from "wrong key" for a caller is an oracle.
 */
export function decryptToken(payload: string, aad?: string): string {
  if (typeof payload !== "string" || payload.length === 0) {
    throw new TokenDecryptionError("Encrypted payload is empty");
  }

  const segments = payload.split(SEPARATOR);

  if (segments.length !== SEGMENT_COUNT) {
    throw new TokenDecryptionError("Encrypted payload is malformed");
  }

  const [version, ivSegment, authTagSegment, ciphertextSegment] = segments as [
    string,
    string,
    string,
    string,
  ];

  if (version !== VERSION) {
    // Explicit and non-opaque: an unknown version is a deployment/rotation
    // problem, not an attack, and the operator needs to see it.
    throw new TokenDecryptionError(
      `Unsupported encrypted payload version "${version}" (expected "${VERSION}")`,
    );
  }

  const key = getEncryptionKey();

  try {
    const iv = Buffer.from(ivSegment, "base64url");
    const authTag = Buffer.from(authTagSegment, "base64url");
    const ciphertext = Buffer.from(ciphertextSegment, "base64url");

    // Check lengths before handing anything to the cipher: setAuthTag accepts
    // some short tags, and a short tag means weaker authentication.
    if (iv.length !== IV_BYTES) {
      throw new Error(`Invalid IV length: ${String(iv.length)}`);
    }
    if (authTag.length !== AUTH_TAG_BYTES) {
      throw new Error(`Invalid auth tag length: ${String(authTag.length)}`);
    }

    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAuthTag(authTag);

    if (aad !== undefined) {
      decipher.setAAD(Buffer.from(aad, "utf8"));
    }

    // `final()` is where GCM verifies the tag and throws on any mismatch.
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new TokenDecryptionError("Failed to decrypt token", { cause });
  }
}

/**
 * Cheap structural check for a value produced by {@link encryptToken}.
 *
 * Useful for migrations that need to tell encrypted rows from legacy plaintext
 * ones. Does not verify authenticity — only {@link decryptToken} does that.
 */
export function isEncryptedToken(value: string): boolean {
  return value.startsWith(`${VERSION}${SEPARATOR}`) && value.split(SEPARATOR).length === SEGMENT_COUNT;
}
