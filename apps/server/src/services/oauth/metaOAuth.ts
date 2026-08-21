/**
 * Meta (Facebook + Instagram) OAuth.
 *
 * Classic Facebook Login, not Login for Business — see the Phase 3 plan. Two
 * things about Meta's model drive this file and surprise most people:
 *
 *   1. **There is no PKCE.** Meta's manual flow documents no `code_challenge`.
 *      CSRF protection is the `state` parameter alone.
 *
 *   2. **There is no `refresh_token` grant.** A short-lived user token is
 *      upgraded to a long-lived one (~60 days) with `grant_type=fb_exchange_token`,
 *      and that same call re-exchanges it later. Page tokens derived from a
 *      long-lived user token do not expire at all.
 *
 * So the thing worth storing and refreshing is the *user* token, while the token
 * used to publish is the *Page* token.
 */

import { env } from "../../config/env.js";
import { PermanentPostError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import { platformFetch } from "../dispatchers/http.js";

const log = createLogger("oauth:meta");

/**
 * Permissions requested at connect time.
 *
 * All four require App Review before they work for anyone without a role on the
 * app; in Development mode an admin/developer/tester can grant them directly.
 */
export const META_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts",
  "instagram_basic",
  "instagram_content_publish",
] as const;

function graphUrl(path: string): string {
  return `https://graph.facebook.com/${env.META_GRAPH_VERSION}${path}`;
}

/** Builds the authorization URL. Note the absence of any PKCE parameter. */
export function buildAuthorizationUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: env.META_APP_ID,
    redirect_uri: env.META_REDIRECT_URI,
    state,
    response_type: "code",
    scope: META_SCOPES.join(","),
  });

  return `https://www.facebook.com/${env.META_GRAPH_VERSION}/dialog/oauth?${params.toString()}`;
}

interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
}

export interface LongLivedUserToken {
  readonly accessToken: string;
  /** Absolute expiry. Meta reports ~60 days as `expires_in` seconds. */
  readonly expiresAt: Date;
}

/** Meta omits `expires_in` for tokens that do not expire; assume 60 days. */
const DEFAULT_LONG_LIVED_SECONDS = 60 * 24 * 60 * 60;

function expiryFrom(expiresIn: number | undefined): Date {
  return new Date(Date.now() + (expiresIn ?? DEFAULT_LONG_LIVED_SECONDS) * 1000);
}

/** Exchanges an authorization code for a short-lived user token. */
export async function exchangeCodeForToken(code: string): Promise<string> {
  const params = new URLSearchParams({
    client_id: env.META_APP_ID,
    client_secret: env.META_APP_SECRET,
    redirect_uri: env.META_REDIRECT_URI,
    code,
  });

  const response = await platformFetch<TokenResponse>({
    url: `${graphUrl("/oauth/access_token")}?${params.toString()}`,
    context: { step: "exchange_code" },
  });

  return response.access_token;
}

/**
 * Upgrades a short-lived token to a long-lived one, and re-exchanges an existing
 * long-lived token to extend it.
 *
 * The same call serves both purposes — this is Meta's substitute for a refresh
 * grant, and it is what the daily refresh job invokes.
 */
export async function exchangeForLongLivedToken(userToken: string): Promise<LongLivedUserToken> {
  const params = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: env.META_APP_ID,
    client_secret: env.META_APP_SECRET,
    fb_exchange_token: userToken,
  });

  const response = await platformFetch<TokenResponse>({
    url: `${graphUrl("/oauth/access_token")}?${params.toString()}`,
    context: { step: "long_lived_exchange" },
  });

  return {
    accessToken: response.access_token,
    expiresAt: expiryFrom(response.expires_in),
  };
}

export interface PublishableTarget {
  readonly platform: "facebook" | "instagram";
  /** Page id, or IG Business account id. */
  readonly platformAccountId: string;
  readonly accountName: string | null;
  /**
   * The Page access token. Used for publishing on both platforms — Instagram
   * content publishing goes through the Page that owns the IG account.
   */
  readonly pageAccessToken: string;
}

interface AccountsResponse {
  data?: {
    id: string;
    name?: string;
    access_token?: string;
    instagram_business_account?: { id: string; username?: string };
  }[];
}

/**
 * Lists everything this user can publish to.
 *
 * One Page yields up to two targets: the Page itself (Facebook Reels) and the
 * Instagram Business account linked to it, when there is one. An Instagram
 * account that is personal, or not linked to a Page, simply will not appear —
 * which is the most common reason a user "sees no Instagram account".
 *
 * @throws {PermanentPostError} If the user granted no Pages.
 */
export async function listPublishableTargets(
  longLivedUserToken: string,
): Promise<PublishableTarget[]> {
  const response = await platformFetch<AccountsResponse>({
    url: `${graphUrl("/me/accounts")}?fields=id,name,access_token,instagram_business_account{id,username}`,
    accessToken: longLivedUserToken,
    context: { step: "list_accounts" },
  });

  const pages = response.data ?? [];

  if (pages.length === 0) {
    throw new PermanentPostError(
      "No Facebook Pages were granted. Connect a Page you manage, and make sure you selected it during authorisation.",
    );
  }

  const targets: PublishableTarget[] = [];

  for (const page of pages) {
    if (page.access_token === undefined) {
      // Without a Page token we cannot publish as this Page; skip rather than
      // storing a target that will fail at publish time.
      log.warn({ pageId: page.id }, "Page returned without an access token — skipping");
      continue;
    }

    targets.push({
      platform: "facebook",
      platformAccountId: page.id,
      accountName: page.name ?? null,
      pageAccessToken: page.access_token,
    });

    const instagram = page.instagram_business_account;

    if (instagram !== undefined) {
      targets.push({
        platform: "instagram",
        platformAccountId: instagram.id,
        accountName: instagram.username ?? null,
        // Deliberately the PAGE token: IG publishing authorises through the Page.
        pageAccessToken: page.access_token,
      });
    }
  }

  log.info({ pageCount: pages.length, targetCount: targets.length }, "Resolved publishable targets");

  return targets;
}
