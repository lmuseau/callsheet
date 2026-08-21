/**
 * Meta OAuth endpoints.
 *
 *   GET /api/auth/meta/connect   → redirect to Facebook's consent dialog
 *   GET /api/auth/meta/callback  → exchange the code and persist the accounts
 *
 * One authorisation can produce several `social_accounts` rows: every Page the
 * user grants becomes a Facebook target, and any Instagram Business account
 * linked to a Page becomes an Instagram target.
 */

import { Router, type Request, type Response } from "express";

import { isDevelopment } from "../../config/env.js";
import { ensureDevelopmentUser } from "../../db/seed.js";
import { saveSocialAccount } from "../../services/accountRepository.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  listPublishableTargets,
} from "../../services/oauth/metaOAuth.js";
import { PermanentPostError, UnauthorizedError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import { consumeOAuthState, createOAuthState } from "./oauthState.js";

const log = createLogger("auth:meta");

export const metaAuthRouter: Router = Router();

/**
 * Resolves the user starting the flow.
 *
 * TODO(phase-4): SECURITY — replace with the authenticated session user. Until
 * then this is development-only, and refuses elsewhere rather than attributing
 * a stranger's social account to a shared dev user.
 */
async function resolveUserId(): Promise<string> {
  if (isDevelopment) return ensureDevelopmentUser();

  throw new UnauthorizedError(
    "Authentication is not implemented yet, so connecting accounts is disabled outside development.",
  );
}

metaAuthRouter.get("/connect", async (_req: Request, res: Response) => {
  const userId = await resolveUserId();

  // No PKCE: Meta's flow does not support it. `state` is the CSRF defence.
  const state = await createOAuthState(userId, "meta");

  log.info({ userId }, "Starting Meta OAuth flow");

  res.redirect(buildAuthorizationUrl(state));
});

metaAuthRouter.get("/callback", async (req: Request, res: Response) => {
  // Meta reports a declined consent screen here rather than as an HTTP error.
  const error = typeof req.query["error"] === "string" ? req.query["error"] : undefined;

  if (error !== undefined) {
    const description =
      typeof req.query["error_description"] === "string"
        ? req.query["error_description"]
        : "Authorisation was declined.";

    log.warn({ error }, "Meta authorisation declined");
    res.status(400).json({ error: { code: "OAUTH_DECLINED", message: description } });
    return;
  }

  const code = typeof req.query["code"] === "string" ? req.query["code"] : "";
  const state = typeof req.query["state"] === "string" ? req.query["state"] : "";

  if (code === "") {
    throw new UnauthorizedError("Missing authorisation code.");
  }

  // Single-use: a replayed callback finds nothing and is rejected.
  const { userId } = await consumeOAuthState(state, "meta");

  const shortLived = await exchangeCodeForToken(code);
  const longLived = await exchangeForLongLivedToken(shortLived);
  const targets = await listPublishableTargets(longLived.accessToken);

  if (targets.length === 0) {
    throw new PermanentPostError(
      "No publishable accounts were found. Connect a Facebook Page, and link an Instagram Business or Creator account to it.",
    );
  }

  const connected = [];

  for (const target of targets) {
    const saved = await saveSocialAccount({
      userId,
      platform: target.platform,
      platformAccountId: target.platformAccountId,
      accountName: target.accountName,
      // The Page token publishes; the long-lived USER token is what
      // fb_exchange_token re-exchanges later, so it is stored as the refresh
      // credential. Meta has no refresh_token grant — see metaOAuth.ts.
      accessToken: target.pageAccessToken,
      refreshToken: longLived.accessToken,
      tokenExpiresAt: longLived.expiresAt,
    });

    connected.push({
      id: saved.id,
      platform: saved.platform,
      accountName: saved.accountName,
    });
  }

  log.info({ userId, count: connected.length }, "Connected Meta accounts");

  res.status(201).json({ connected });
});
