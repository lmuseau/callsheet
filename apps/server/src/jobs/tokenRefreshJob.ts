/**
 * Proactive token refresh.
 *
 * Connected accounts go stale on their own. A user who connects an account and
 * schedules a post for six weeks out will find the token expired by the time the
 * worker runs, and the post fails for a reason they cannot see. This job renews
 * credentials before that happens.
 *
 * What "refresh" means differs sharply by platform, and the naive reading of
 * OAuth does not apply to Meta:
 *
 *   - **Meta has no `refresh_token` grant.** A long-lived user token (~60 days)
 *     is re-exchanged through `grant_type=fb_exchange_token`. That user token is
 *     what we store in `encryptedRefreshToken`; the Page token in
 *     `encryptedAccessToken` is what publishes, and it does not expire.
 *   - **Facebook rows are refreshed too**, even though the Page token they
 *     publish with never expires. What lapses is the long-lived user token
 *     stored beside it, and that token is the only way to re-derive a Page
 *     token if one is ever invalidated.
 *   - **TikTok** would use a real refresh grant with a rotating refresh token —
 *     the per-platform threshold structure is kept ready for it.
 *
 * BullMQ v6 note: repeatable jobs were removed; scheduling is `upsertJobScheduler`.
 */

import { Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";

import { env } from "../config/env.js";
import {
  getDecryptedAccountTokens,
  listAccountsNeedingRefresh,
  saveSocialAccount,
} from "../services/accountRepository.js";
import {
  exchangeForLongLivedToken,
  listPublishableTargets,
} from "../services/oauth/metaOAuth.js";
import type { PlatformName } from "../db/schema.js";
import { PermanentPostError, isAppError, toError } from "../utils/errors.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("jobs:tokenRefresh");

export const TOKEN_REFRESH_QUEUE_NAME = "token-refresh";
export const TOKEN_REFRESH_JOB_NAME = "refresh-expiring-tokens";
export const TOKEN_REFRESH_SCHEDULER_ID = "token-refresh";

/**
 * Daily at 03:00.
 *
 * Meta's tokens live ~60 days, so a daily sweep with a 7-day window gives seven
 * chances to renew before anything lapses. Hourly would be 24× the Redis
 * commands for no additional safety — and free-tier Upstash is command-capped.
 */
export const TOKEN_REFRESH_CRON = "0 3 * * *";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How much remaining life triggers a renewal, per platform.
 *
 * Meta: 7 days out of ~60. TikTok's would be ~2 hours out of 24 — deliberately
 * left commented rather than deleted, so the shape is obvious when it lands.
 */
export const REFRESH_THRESHOLDS: Readonly<Partial<Record<PlatformName, number>>> = {
  instagram: 7 * DAY_MS,
  // Facebook is included even though the Page token it publishes with never
  // expires. The credential being renewed is the long-lived USER token stored
  // alongside it, which does lapse at ~60 days — and losing that means losing
  // the ability to re-derive a Page token if one is later invalidated by a
  // password change or a permission revoke. Skipping Facebook here would leave
  // those accounts unrecoverable rather than merely unrefreshed.
  facebook: 7 * DAY_MS,
  // tiktok: 2 * 60 * 60 * 1000,
};

export interface TokenRefreshResult {
  readonly scanned: number;
  readonly refreshed: number;
  readonly failed: number;
  readonly skipped: number;
}

let connection: Redis | undefined;
let queue: Queue | undefined;
let worker: Worker<Record<string, never>, TokenRefreshResult> | undefined;

function getConnection(): Redis {
  if (connection === undefined) {
    connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    connection.on("error", (error: Error) => {
      log.error({ err: error }, "Token refresh Redis error");
    });
  }
  return connection;
}

export function getTokenRefreshQueue(): Queue {
  queue ??= new Queue(TOKEN_REFRESH_QUEUE_NAME, { connection: getConnection() });
  return queue;
}

/**
 * Renews one Meta account.
 *
 * Re-exchanges the stored long-lived user token, then re-derives the Page token
 * — a Page token can be invalidated independently (password change, permission
 * revoke), so re-deriving is what actually repairs the account rather than just
 * extending a date.
 */
async function refreshMetaAccount(socialAccountId: string): Promise<void> {
  const credentials = await getDecryptedAccountTokens(socialAccountId);

  if (credentials.refreshToken === null) {
    throw new PermanentPostError(
      "No stored user token to re-exchange. The account must be reconnected.",
      { context: { socialAccountId } },
    );
  }

  const longLived = await exchangeForLongLivedToken(credentials.refreshToken);
  const targets = await listPublishableTargets(longLived.accessToken);

  const match = targets.find(
    (target) =>
      target.platform === credentials.platform &&
      target.platformAccountId === credentials.platformAccountId,
  );

  if (match === undefined) {
    // The user removed the Page, unlinked the IG account, or revoked access.
    throw new PermanentPostError(
      "This account is no longer accessible with the granted permissions. It must be reconnected.",
      { context: { socialAccountId, platform: credentials.platform } },
    );
  }

  // Upsert on the business key updates in place and re-encrypts under the same
  // AAD, so the row keeps its id and existing deliveries stay valid.
  await saveSocialAccount({
    userId: credentials.userId,
    platform: credentials.platform,
    platformAccountId: credentials.platformAccountId,
    accountName: match.accountName,
    accessToken: match.pageAccessToken,
    refreshToken: longLived.accessToken,
    tokenExpiresAt: longLived.expiresAt,
  });
}

/**
 * One sweep.
 *
 * Accounts are settled individually: a single revoked grant must not abort the
 * run and leave every later account unrenewed.
 */
export async function runTokenRefresh(): Promise<TokenRefreshResult> {
  const due = await listAccountsNeedingRefresh(REFRESH_THRESHOLDS);

  log.info({ count: due.length }, "Token refresh sweep starting");

  let refreshed = 0;
  let failed = 0;
  const skipped = 0;

  for (const account of due) {
    try {
      await refreshMetaAccount(account.id);
      refreshed += 1;
      log.info(
        { socialAccountId: account.id, platform: account.platform },
        "Refreshed account credentials",
      );
    } catch (cause) {
      failed += 1;
      const error = toError(cause);
      const permanent = isAppError(error) && !error.retryable && error.statusCode < 500;

      log.error(
        {
          socialAccountId: account.id,
          platform: account.platform,
          permanent,
          err: isAppError(error) ? error.toJSON() : error,
        },
        permanent
          ? "Account needs reconnecting — will not retry"
          : "Token refresh failed; will retry on the next sweep",
      );
    }
  }

  const result: TokenRefreshResult = { scanned: due.length, refreshed, failed, skipped };
  log.info(result, "Token refresh sweep complete");
  return result;
}

/** Registers the recurring schedule. Idempotent — safe on every worker boot. */
export async function registerTokenRefreshSchedule(): Promise<void> {
  await getTokenRefreshQueue().upsertJobScheduler(
    TOKEN_REFRESH_SCHEDULER_ID,
    { pattern: TOKEN_REFRESH_CRON },
    { name: TOKEN_REFRESH_JOB_NAME },
  );

  log.info({ cron: TOKEN_REFRESH_CRON }, "Token refresh schedule registered");
}

export function startTokenRefreshWorker(): Worker<Record<string, never>, TokenRefreshResult> {
  if (worker !== undefined) return worker;

  worker = new Worker<Record<string, never>, TokenRefreshResult>(
    TOKEN_REFRESH_QUEUE_NAME,
    async (_job: Job) => runTokenRefresh(),
    {
      connection: getConnection(),
      // One sweep at a time: concurrent sweeps would race on the same rows.
      concurrency: 1,
    },
  );

  worker.on("failed", (_job, error) => {
    log.error({ err: error }, "Token refresh job failed");
  });

  worker.on("error", (error) => {
    log.error({ err: error }, "Token refresh worker error");
  });

  return worker;
}

export async function closeTokenRefresh(): Promise<void> {
  if (worker !== undefined) {
    await worker.close();
    worker = undefined;
  }
  if (queue !== undefined) {
    await queue.close();
    queue = undefined;
  }
  if (connection !== undefined) {
    await connection.quit();
    connection = undefined;
  }
}

export { UnrecoverableError };
