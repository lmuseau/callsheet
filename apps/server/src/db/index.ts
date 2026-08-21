/**
 * Database connection.
 *
 * Two drivers, selected by connection string:
 *
 *   - Neon hosts get `@neondatabase/serverless`, per the architectural decision.
 *     Specifically the WebSocket `Pool` (neon-serverless), not the HTTP driver —
 *     `neon-http` cannot do multi-statement transactions, and the delivery
 *     bookkeeping in deliveryRepository depends on them.
 *
 *   - Everything else gets `node-postgres`. This is not a fallback for its own
 *     sake: `@neondatabase/serverless` talks to Neon's proxy, so it cannot reach
 *     the plain `postgres:16-alpine` in docker-compose. Without this branch,
 *     local development and CI would have no database at all.
 *
 * Both drivers expose the same Drizzle query API and both extend
 * `PgDatabase<HKT, TSchema>`, so each is assignable to the shared `Database`
 * type with no cast. The split is contained entirely within this file and no
 * caller needs to know which one is live.
 */

import { neonConfig, Pool as NeonPool } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-serverless";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import ws from "ws";

import { env } from "../config/env.js";
import { createLogger } from "../utils/logger.js";
import * as schema from "./schema.js";

const log = createLogger("db");

/**
 * The application's database handle.
 *
 * Typed at the `PgDatabase` base both drivers extend, so callers are written
 * once and work against either.
 */
export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;

/** True when the connection string points at Neon rather than a local Postgres. */
export function isNeonConnectionString(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".neon.tech");
  } catch {
    return false;
  }
}

function createDatabase(): { db: Database; close: () => Promise<void> } {
  const url = env.DATABASE_URL;

  if (isNeonConnectionString(url)) {
    // Node has no native WebSocket in the versions we support, so the driver
    // needs one supplied. Harmless on newer runtimes that do.
    neonConfig.webSocketConstructor = ws;

    const pool = new NeonPool({ connectionString: url });
    log.info({ driver: "neon-serverless" }, "Database driver selected");

    return {
      db: drizzleNeon({ client: pool, schema }),
      close: () => pool.end(),
    };
  }

  const pool = new pg.Pool({
    connectionString: url,
    // Free-tier Postgres has a low connection ceiling, and we run two processes
    // (API + worker) against it. Keep each one's share modest.
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on("error", (error: Error) => {
    // Idle-client errors surface here rather than on a query, and an unhandled
    // 'error' event on a Pool takes the process down.
    log.error({ err: error }, "Postgres pool error");
  });

  log.info({ driver: "node-postgres" }, "Database driver selected");

  return {
    db: drizzleNodePg({ client: pool, schema }),
    close: () => pool.end(),
  };
}

const instance = createDatabase();

export const db: Database = instance.db;

/** Closes the pool. Call during graceful shutdown. */
export async function closeDatabase(): Promise<void> {
  await instance.close();
}

/** Connectivity probe for the readiness endpoint. */
export async function pingDatabase(): Promise<boolean> {
  try {
    await db.execute("select 1");
    return true;
  } catch (error) {
    log.error({ err: error }, "Database ping failed");
    return false;
  }
}

export { schema };
export * from "./schema.js";
