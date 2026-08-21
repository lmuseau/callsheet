/**
 * Integration-test database harness. Never imported by application code.
 *
 * Tests run against a dedicated `<database>_test` database derived from
 * DATABASE_URL, created on demand. Using the development database instead would
 * mean the truncation between tests wipes real local data.
 *
 * The important behaviour here is the failure mode: if the database is
 * unreachable, tests SKIP locally (so `pnpm test` still works with Docker down)
 * but FAIL in CI. A suite that silently skips its integration tests in CI is
 * worse than having none, because it reports green either way.
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import * as schema from "./schema.js";

/** Tables in dependency order; children truncate before parents. */
const TABLES = [
  "post_deliveries",
  "scheduled_posts",
  "media_assets",
  "social_accounts",
  "users",
] as const;

export type TestDatabase = NodePgDatabase<typeof schema>;

let pool: pg.Pool | undefined;
let database: TestDatabase | undefined;

const LOCAL_FALLBACK = "postgresql://callsheet:local_dev_password@localhost:5432/callsheet";

/**
 * Where the test databases live.
 *
 * TEST_DATABASE_URL wins over DATABASE_URL deliberately. Once DATABASE_URL
 * points at Neon, deriving test databases from it would create one per Vitest
 * worker on the production host and truncate tables across the network — slow,
 * wasteful of free-tier compute, and destructive setup aimed at the real
 * database. CI sets only DATABASE_URL (its own Postgres service), so the
 * fallback is what runs there.
 */
function baseConnectionString(): string {
  return process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"] ?? LOCAL_FALLBACK;
}

/**
 * `…/callsheet` becomes `…/callsheet_test_<worker>`, leaving credentials alone.
 *
 * The worker suffix is load-bearing. Vitest runs test FILES in parallel across
 * forked workers; without a database per worker, one file's `truncateAll()`
 * deletes rows another file is midway through asserting on, producing failures
 * that look like FK and uniqueness bugs in the schema rather than crosstalk.
 */
export function testConnectionString(): string {
  const url = new URL(baseConnectionString());
  const raw = url.pathname.replace(/^\//, "") || "callsheet";
  // Strip any suffix already applied, so this stays idempotent when called
  // again after applyTestEnv() has rewritten DATABASE_URL.
  const base = raw.replace(/_test(_\d+)?$/, "");
  const worker = process.env["VITEST_WORKER_ID"] ?? "1";
  url.pathname = `/${base}_test_${worker}`;
  return url.toString();
}

/** Connects to the maintenance database and creates the test DB if absent. */
async function ensureTestDatabaseExists(): Promise<void> {
  const url = new URL(testConnectionString());
  const targetName = url.pathname.replace(/^\//, "");

  const adminUrl = new URL(url.toString());
  adminUrl.pathname = "/postgres";

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();

  try {
    const existing = await admin.query("select 1 from pg_database where datname = $1", [
      targetName,
    ]);

    if (existing.rowCount === 0) {
      // Identifier cannot be parameterised, hence the quoted interpolation. The
      // name is derived from our own connection string, not user input.
      await admin.query(`create database "${targetName.replace(/"/g, '""')}"`);
    }
  } finally {
    await admin.end();
  }
}

/**
 * Points DATABASE_URL at the test database and fills in every other variable
 * env.ts demands.
 *
 * MUST be called at module top level, before any application module is
 * imported. The repositories bind a singleton `db` from `env.DATABASE_URL` at
 * import time, so calling this afterwards would leave them pointed at the
 * development database — and the truncation between tests would wipe it.
 */
export function applyTestEnv(): void {
  // Redirect the app singleton at the test database too — repositories bind
  // `db` from env at import time.
  process.env["DATABASE_URL"] = testConnectionString();
  process.env["NODE_ENV"] ??= "test";
  process.env["LOG_LEVEL"] = "silent";
  process.env["ENCRYPTION_KEY"] ??= "a".repeat(64);
  process.env["SESSION_SECRET"] ??= "b".repeat(64);
  process.env["APP_BASE_URL"] ??= "http://localhost:4000";
  process.env["REDIS_URL"] ??= "redis://localhost:6379";
  process.env["R2_ACCOUNT_ID"] ??= "test-account";
  process.env["R2_ACCESS_KEY_ID"] ??= "test-key";
  process.env["R2_SECRET_ACCESS_KEY"] ??= "test-secret";
  process.env["R2_BUCKET"] ??= "test-bucket";
  process.env["META_APP_ID"] ??= "test-meta-id";
  process.env["META_APP_SECRET"] ??= "test-meta-secret";
  process.env["META_REDIRECT_URI"] ??= "http://localhost:4000/cb";
  process.env["TIKTOK_CLIENT_KEY"] ??= "test-tiktok-key";
  process.env["TIKTOK_CLIENT_SECRET"] ??= "test-tiktok-secret";
  process.env["TIKTOK_REDIRECT_URI"] ??= "http://localhost:4000/cb";
}

export interface TestDatabaseHandle {
  readonly db: TestDatabase;
  readonly available: true;
}

export interface UnavailableHandle {
  readonly available: false;
  readonly reason: string;
}

/**
 * Prepares the test database: creates it, applies migrations, returns a handle.
 *
 * @throws If the database is unreachable while running in CI.
 */
export async function setupTestDatabase(): Promise<TestDatabaseHandle | UnavailableHandle> {
  try {
    await ensureTestDatabaseExists();

    pool = new pg.Pool({ connectionString: testConnectionString(), max: 4 });
    database = drizzle({ client: pool, schema });

    // Applies the same committed migrations production runs — so these tests
    // exercise the real DDL, not a schema pushed straight from the TS model.
    await migrate(database, { migrationsFolder: "./drizzle" });

    return { db: database, available: true };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);

    if (process.env["CI"] !== undefined && process.env["CI"] !== "") {
      throw new Error(
        `Integration tests require PostgreSQL, and CI has no working database: ${reason}`,
        { cause },
      );
    }

    return { available: false, reason };
  }
}

/** Empties every table. RESTART IDENTITY keeps sequences deterministic. */
export async function truncateAll(): Promise<void> {
  if (database === undefined) return;
  await database.execute(
    `truncate table ${TABLES.map((t) => `"${t}"`).join(", ")} restart identity cascade`,
  );
}

export async function teardownTestDatabase(): Promise<void> {
  await pool?.end();
  pool = undefined;
  database = undefined;
}

/** Message shown when the suite skips locally. */
export function skipMessage(reason: string): string {
  return `Skipping database integration tests — PostgreSQL unreachable (${reason}). Run \`pnpm db:up\` to enable them.`;
}
