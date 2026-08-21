/**
 * OAuth state storage.
 *
 * The `state` parameter is what stops an attacker completing an OAuth flow into
 * someone else's account: the callback is only honoured if it carries a state we
 * issued, and we bind that state to the user who started the flow.
 *
 * Stored in Redis with a short TTL because it is genuinely ephemeral. Two
 * properties matter:
 *
 *   - **Single use.** Consumed with GETDEL, so a replayed callback finds
 *     nothing. Without this, a leaked callback URL stays usable until it expires.
 *   - **Bound to a user.** The callback trusts the stored userId, never anything
 *     in the query string.
 *
 * `codeVerifier` is present but unused: no platform currently in scope supports
 * PKCE (Meta documents none). It is reserved so TikTok — which does — slots in
 * without reshaping this module.
 */

import { randomBytes } from "node:crypto";

import { Redis } from "ioredis";

import { env } from "../../config/env.js";
import { UnauthorizedError, toError } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("auth:state");

/** Long enough for a slow consent screen, short enough to limit exposure. */
const STATE_TTL_SECONDS = 600;

const KEY_PREFIX = "oauth:state:";

export interface OAuthStatePayload {
  readonly userId: string;
  readonly platform: string;
  /** Reserved for PKCE. Unused while Meta is the only platform. */
  readonly codeVerifier?: string;
  readonly createdAt: string;
}

let connection: Redis | undefined;

function getConnection(): Redis {
  if (connection === undefined) {
    connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
    connection.on("error", (error: Error) => {
      log.error({ err: error }, "OAuth state Redis error");
    });
  }
  return connection;
}

/** 256 bits of entropy — not guessable, not derived from anything predictable. */
export function generateState(): string {
  return randomBytes(32).toString("base64url");
}

/** Stores the pending flow and returns the state to send to the provider. */
export async function createOAuthState(
  userId: string,
  platform: string,
  codeVerifier?: string,
): Promise<string> {
  const state = generateState();

  const payload: OAuthStatePayload = {
    userId,
    platform,
    ...(codeVerifier === undefined ? {} : { codeVerifier }),
    createdAt: new Date().toISOString(),
  };

  await getConnection().set(
    `${KEY_PREFIX}${state}`,
    JSON.stringify(payload),
    "EX",
    STATE_TTL_SECONDS,
  );

  log.debug({ userId, platform }, "Issued OAuth state");

  return state;
}

/**
 * Consumes a state, single-use.
 *
 * @throws {UnauthorizedError} If the state is unknown, expired, already used, or
 *   was issued for a different platform. All four are reported identically —
 *   distinguishing them tells an attacker which guess was closer.
 */
export async function consumeOAuthState(
  state: string,
  expectedPlatform: string,
): Promise<OAuthStatePayload> {
  if (state === "") {
    throw new UnauthorizedError("Missing OAuth state parameter.");
  }

  let raw: string | null;

  try {
    // GETDEL is atomic: two concurrent callbacks cannot both succeed.
    raw = await getConnection().getdel(`${KEY_PREFIX}${state}`);
  } catch (cause) {
    throw new UnauthorizedError("Could not verify the OAuth state.", { cause: toError(cause) });
  }

  if (raw === null) {
    throw new UnauthorizedError(
      "This authorisation link has expired or already been used. Please start again.",
    );
  }

  let payload: OAuthStatePayload;

  try {
    payload = JSON.parse(raw) as OAuthStatePayload;
  } catch (cause) {
    throw new UnauthorizedError("Malformed OAuth state.", { cause: toError(cause) });
  }

  if (payload.platform !== expectedPlatform) {
    // A state issued for one provider must not be redeemable at another.
    throw new UnauthorizedError(
      "This authorisation link has expired or already been used. Please start again.",
    );
  }

  return payload;
}

export async function closeOAuthStateStore(): Promise<void> {
  if (connection !== undefined) {
    await connection.quit();
    connection = undefined;
  }
}

export { STATE_TTL_SECONDS };
