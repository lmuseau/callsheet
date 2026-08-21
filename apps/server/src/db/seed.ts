/**
 * Development-only seeding.
 *
 * media_assets.user_id is a real foreign key, so the presign endpoint needs a
 * genuine users row to point at. Until authentication lands there is no such
 * user, and this fills the gap for local work ONLY — it refuses to run outside
 * development so a production deploy can never quietly create a shared account
 * that every upload is attributed to.
 */

import { eq } from "drizzle-orm";

import { isDevelopment, isTest } from "../config/env.js";
import { createLogger } from "../utils/logger.js";
import { db } from "./index.js";
import { users } from "./schema.js";

const log = createLogger("db:seed");

const DEV_USER_EMAIL = "dev@callsheet.local";

/**
 * Returns the development user's id, creating the row if absent.
 *
 * @throws If called outside development or test.
 */
export async function ensureDevelopmentUser(): Promise<string> {
  if (!isDevelopment && !isTest) {
    throw new Error(
      "ensureDevelopmentUser() must never run outside development. Wire real authentication instead.",
    );
  }

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, DEV_USER_EMAIL))
    .limit(1);

  const found = existing[0];
  if (found !== undefined) return found.id;

  const inserted = await db
    .insert(users)
    .values({ email: DEV_USER_EMAIL })
    // Concurrent boots of the API and worker can race here.
    .onConflictDoNothing({ target: users.email })
    .returning({ id: users.id });

  const created = inserted[0];

  if (created !== undefined) {
    log.warn({ userId: created.id, email: DEV_USER_EMAIL }, "Seeded development user");
    return created.id;
  }

  // Lost the race — the other process created it.
  const raced = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, DEV_USER_EMAIL))
    .limit(1);

  const row = raced[0];
  if (row === undefined) throw new Error("Failed to seed the development user");
  return row.id;
}

export { DEV_USER_EMAIL };
