/**
 * Social account persistence.
 *
 * The only place OAuth tokens cross between plaintext and storage. Two rules
 * hold everywhere in this file:
 *
 *   1. Tokens are encrypted before they reach the database and decrypted only at
 *      the moment of use. There is no code path that stores one in the clear.
 *
 *   2. The token columns are selected ONLY by getDecryptedAccountTokens. Every
 *      other query uses an explicit column list that omits them, so a token
 *      cannot ride along into a list response or a log line by accident.
 */

import { and, eq, isNotNull, lte, or } from "drizzle-orm";

import { db } from "../db/index.js";
import { socialAccounts, type PlatformName } from "../db/schema.js";
import { decryptToken, encryptToken } from "../utils/crypto.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("services:accountRepository");

/**
 * Additional authenticated data bound to every stored token.
 *
 * Deliberately built from the stable business key rather than the row's uuid.
 * `saveSocialAccount` upserts, so a reconnect keeps the original row id — an
 * id-based AAD would be computed from a uuid that never reaches the database and
 * would stop decrypting after the first reconnect. The business key survives
 * upsert while still binding the ciphertext to one account on one platform for
 * one user: a row copied elsewhere fails its integrity check instead of quietly
 * granting access to the wrong account.
 */
function buildTokenAad(
  userId: string,
  platform: PlatformName,
  platformAccountId: string,
): string {
  return `social_account:${userId}:${platform}:${platformAccountId}`;
}

export interface SaveSocialAccountInput {
  readonly userId: string;
  readonly platform: PlatformName;
  readonly platformAccountId: string;
  readonly accountName?: string | null;
  /** Plaintext. Encrypted here; never stored or logged as given. */
  readonly accessToken: string;
  /** Plaintext, when the platform issues one. Meta long-lived tokens do not. */
  readonly refreshToken?: string | null;
  readonly tokenExpiresAt?: Date | null;
}

/** An account without its credentials. Safe to return from an API or log. */
export interface SocialAccountSummary {
  readonly id: string;
  readonly userId: string;
  readonly platform: PlatformName;
  readonly platformAccountId: string;
  readonly accountName: string | null;
  readonly tokenExpiresAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DecryptedTokens {
  readonly socialAccountId: string;
  readonly userId: string;
  readonly platform: PlatformName;
  readonly platformAccountId: string;
  /** Plaintext. Never log this, never persist it, never put it in an error. */
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly tokenExpiresAt: Date | null;
  /** True when the platform's stated expiry is in the past. */
  readonly isExpired: boolean;
}

/** Column list that excludes the token columns. */
const summaryColumns = {
  id: socialAccounts.id,
  userId: socialAccounts.userId,
  platform: socialAccounts.platform,
  platformAccountId: socialAccounts.platformAccountId,
  accountName: socialAccounts.accountName,
  tokenExpiresAt: socialAccounts.tokenExpiresAt,
  createdAt: socialAccounts.createdAt,
  updatedAt: socialAccounts.updatedAt,
} as const;

/**
 * Stores or refreshes a connected account, encrypting its tokens at rest.
 *
 * Idempotent on `(userId, platform, platformAccountId)`: reconnecting an account
 * updates the existing row in place rather than creating a duplicate, so the
 * account keeps its id and any deliveries already pointing at it stay valid.
 *
 * @throws {ValidationError} If the access token is empty.
 */
export async function saveSocialAccount(
  input: SaveSocialAccountInput,
): Promise<SocialAccountSummary> {
  if (input.accessToken === "") {
    throw new ValidationError("accessToken must not be empty");
  }

  const aad = buildTokenAad(input.userId, input.platform, input.platformAccountId);

  const encryptedAccessToken = encryptToken(input.accessToken, aad);
  const encryptedRefreshToken =
    input.refreshToken != null && input.refreshToken !== ""
      ? encryptToken(input.refreshToken, aad)
      : null;

  const values = {
    userId: input.userId,
    platform: input.platform,
    platformAccountId: input.platformAccountId,
    accountName: input.accountName ?? null,
    encryptedAccessToken,
    encryptedRefreshToken,
    tokenExpiresAt: input.tokenExpiresAt ?? null,
  };

  const rows = await db
    .insert(socialAccounts)
    .values(values)
    .onConflictDoUpdate({
      target: [
        socialAccounts.userId,
        socialAccounts.platform,
        socialAccounts.platformAccountId,
      ],
      set: {
        accountName: values.accountName,
        encryptedAccessToken: values.encryptedAccessToken,
        encryptedRefreshToken: values.encryptedRefreshToken,
        tokenExpiresAt: values.tokenExpiresAt,
        updatedAt: new Date(),
      },
    })
    .returning(summaryColumns);

  const row = rows[0];

  if (row === undefined) {
    throw new NotFoundError("Failed to persist social account", {
      context: { userId: input.userId, platform: input.platform },
    });
  }

  // Note what is absent: no token, no ciphertext, no expiry-bearing secret.
  log.info(
    { socialAccountId: row.id, userId: row.userId, platform: row.platform },
    "Saved social account",
  );

  return row;
}

/**
 * Fetches and decrypts an account's credentials.
 *
 * Called at the point of use inside the worker, so plaintext lives only for the
 * duration of a single dispatch rather than sitting in memory alongside the job.
 *
 * @throws {NotFoundError} If the account does not exist.
 * @throws {TokenDecryptionError} If the ciphertext fails its integrity check —
 *   wrong key, tampered row, or a row moved between accounts.
 */
export async function getDecryptedAccountTokens(
  socialAccountId: string,
): Promise<DecryptedTokens> {
  const rows = await db
    .select({
      id: socialAccounts.id,
      userId: socialAccounts.userId,
      platform: socialAccounts.platform,
      platformAccountId: socialAccounts.platformAccountId,
      encryptedAccessToken: socialAccounts.encryptedAccessToken,
      encryptedRefreshToken: socialAccounts.encryptedRefreshToken,
      tokenExpiresAt: socialAccounts.tokenExpiresAt,
    })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, socialAccountId))
    .limit(1);

  const row = rows[0];

  if (row === undefined) {
    throw new NotFoundError("Social account not found", { context: { socialAccountId } });
  }

  // Rebuilt from the row's own columns, so it matches what saveSocialAccount
  // used. A row whose ownership columns were altered will not decrypt.
  const aad = buildTokenAad(row.userId, row.platform, row.platformAccountId);

  const accessToken = decryptToken(row.encryptedAccessToken, aad);
  const refreshToken =
    row.encryptedRefreshToken === null ? null : decryptToken(row.encryptedRefreshToken, aad);

  return {
    socialAccountId: row.id,
    userId: row.userId,
    platform: row.platform,
    platformAccountId: row.platformAccountId,
    accessToken,
    refreshToken,
    tokenExpiresAt: row.tokenExpiresAt,
    isExpired: row.tokenExpiresAt !== null && row.tokenExpiresAt.getTime() <= Date.now(),
  };
}

/** Lists a user's connected accounts. Never returns credentials. */
export async function listSocialAccounts(userId: string): Promise<SocialAccountSummary[]> {
  return db.select(summaryColumns).from(socialAccounts).where(eq(socialAccounts.userId, userId));
}

/** Looks up one account by its platform identity, without credentials. */
export async function findSocialAccount(
  userId: string,
  platform: PlatformName,
  platformAccountId: string,
): Promise<SocialAccountSummary | null> {
  const rows = await db
    .select(summaryColumns)
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.userId, userId),
        eq(socialAccounts.platform, platform),
        eq(socialAccounts.platformAccountId, platformAccountId),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Accounts whose credentials are due for renewal.
 *
 * Thresholds are per-platform because token lifetimes differ by orders of
 * magnitude: Meta's long-lived user token runs ~60 days, while TikTok's access
 * token lasts 24 hours. A single cutoff cannot serve both — a 24-hour window
 * would match every TikTok token on every run, and a 7-day window would never
 * fire soon enough for one.
 *
 * Rows with no `tokenExpiresAt` are excluded: that is what a non-expiring
 * credential looks like, and there is nothing to renew.
 */
export async function listAccountsNeedingRefresh(
  thresholds: Readonly<Partial<Record<PlatformName, number>>>,
): Promise<SocialAccountSummary[]> {
  const now = Date.now();

  const conditions = Object.entries(thresholds).map(([platform, windowMs]) =>
    and(
      eq(socialAccounts.platform, platform as PlatformName),
      isNotNull(socialAccounts.tokenExpiresAt),
      lte(socialAccounts.tokenExpiresAt, new Date(now + (windowMs ?? 0))),
    ),
  );

  if (conditions.length === 0) return [];

  return db
    .select(summaryColumns)
    .from(socialAccounts)
    .where(conditions.length === 1 ? conditions[0] : or(...conditions));
}

export { buildTokenAad };
