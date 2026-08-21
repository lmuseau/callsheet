/**
 * Environment verification.
 *
 * Checks every external service Callsheet depends on and prints a pass/fail
 * table. Deliberately prints only non-sensitive metadata — hostnames, bucket
 * names, server versions. Never a key, a token, or a presigned URL (which is
 * itself a working credential).
 *
 * Exits non-zero on failure, so it doubles as a pre-deploy gate.
 *
 *   pnpm verify:env
 */

import "dotenv/config";

// The report IS the output. Application modules are imported dynamically below,
// so setting this before those imports keeps pino from interleaving log lines
// through the table.
process.env["LOG_LEVEL"] = "silent";

type Status = "pass" | "fail" | "skip";

interface CheckResult {
  readonly name: string;
  readonly status: Status;
  readonly detail: string;
  /** Shown indented under a failure — what to actually do about it. */
  readonly remedy?: string;
}

/** Values shipped in .env.example that mean "not configured yet". */
const PLACEHOLDER_PATTERN = /^(local-|test-|000000$|$)/;

function isPlaceholder(value: string | undefined): boolean {
  return value === undefined || PLACEHOLDER_PATTERN.test(value.trim());
}

function readEnv(key: string): string | undefined {
  const value = process.env[key];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

/** Hostname only — connection strings carry credentials in the userinfo part. */
function safeHost(connectionString: string): string {
  try {
    return new URL(connectionString).hostname;
  } catch {
    return "<unparseable>";
  }
}

function errorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  // Driver errors carry multi-line params/stack detail that wrecks the table.
  return message.split("\n")[0]?.trim() ?? message;
}

/** True when a connection string points at a local container rather than a host. */
function isLocal(connectionString: string): boolean {
  const host = safeHost(connectionString);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/* -------------------------------------------------------------------------- */
/* Config shape                                                               */
/* -------------------------------------------------------------------------- */

function checkSecrets(): CheckResult[] {
  const results: CheckResult[] = [];

  const key = readEnv("ENCRYPTION_KEY");
  if (key === undefined) {
    results.push({
      name: "ENCRYPTION_KEY",
      status: "fail",
      detail: "not set",
      remedy: "openssl rand -hex 32",
    });
  } else if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    results.push({
      name: "ENCRYPTION_KEY",
      status: "fail",
      detail: `must be 64 hex characters, got ${String(key.length)}`,
      remedy: "openssl rand -hex 32",
    });
  } else {
    results.push({ name: "ENCRYPTION_KEY", status: "pass", detail: "valid 32-byte key" });
  }

  const session = readEnv("SESSION_SECRET");
  results.push(
    session !== undefined && session.length >= 32
      ? { name: "SESSION_SECRET", status: "pass", detail: "set" }
      : {
          name: "SESSION_SECRET",
          status: "fail",
          detail: "missing or shorter than 32 characters",
          remedy: "openssl rand -hex 32",
        },
  );

  return results;
}

function checkOAuthConfig(): CheckResult[] {
  const results: CheckResult[] = [];

  const metaId = readEnv("META_APP_ID");
  if (isPlaceholder(metaId)) {
    results.push({ name: "Meta app", status: "skip", detail: "not configured (see docs/SETUP.md §5)" });
  } else if (!/^\d+$/.test(metaId ?? "")) {
    results.push({
      name: "Meta app",
      status: "fail",
      detail: "META_APP_ID should be all digits",
      remedy: "Copy the App ID from developers.facebook.com → App Settings → Basic",
    });
  } else {
    const version = readEnv("META_GRAPH_VERSION") ?? "unset";
    const stale = /^v(1\d|2[0-4])\./.test(version);
    results.push({
      name: "Meta app",
      status: stale ? "fail" : "pass",
      detail: stale ? `Graph ${version} is behind current (v25.0)` : `app configured, Graph ${version}`,
      ...(stale ? { remedy: "Set META_GRAPH_VERSION=v25.0" } : {}),
    });
  }

  const tiktokKey = readEnv("TIKTOK_CLIENT_KEY");
  if (isPlaceholder(tiktokKey)) {
    results.push({ name: "TikTok app", status: "skip", detail: "not configured (see docs/SETUP.md §6)" });
  } else {
    const redirect = readEnv("TIKTOK_REDIRECT_URI") ?? "";
    // TikTok rejects http:// redirect URIs outright, including localhost.
    const httpsOk = redirect.startsWith("https://");
    results.push({
      name: "TikTok app",
      status: httpsOk ? "pass" : "fail",
      detail: httpsOk ? "app configured, redirect is https" : "TIKTOK_REDIRECT_URI must be https",
      ...(httpsOk ? {} : { remedy: "TikTok rejects http/localhost. Use `ngrok http 4000` and register that URL." }),
    });
  }

  // Only relevant once TikTok is in play.
  if (!isPlaceholder(tiktokKey)) {
    const publicBase = readEnv("R2_PUBLIC_BASE_URL");
    results.push(
      isPlaceholder(publicBase)
        ? {
            name: "TikTok media domain",
            status: "fail",
            detail: "R2_PUBLIC_BASE_URL is required for TikTok",
            remedy:
              "PULL_FROM_URL verifies the domain, and *.r2.cloudflarestorage.com is Cloudflare's. Connect an R2 custom domain (docs/SETUP.md §2).",
          }
        : { name: "TikTok media domain", status: "pass", detail: safeHost(publicBase ?? "") },
    );
  }

  return results;
}

/* -------------------------------------------------------------------------- */
/* Database                                                                   */
/* -------------------------------------------------------------------------- */

async function checkDatabase(): Promise<CheckResult[]> {
  const url = readEnv("DATABASE_URL");

  if (url === undefined) {
    return [{ name: "Database", status: "fail", detail: "DATABASE_URL not set", remedy: "docs/SETUP.md §3" }];
  }

  const { isNeonConnectionString } = await import("../db/index.js");
  const driver = isNeonConnectionString(url) ? "neon-serverless" : "node-postgres";

  try {
    const { db } = await import("../db/index.js");

    // `Database` is typed at the PgDatabase base so one type serves both
    // drivers, which leaves execute() returning `unknown` — the raw result shape
    // is driver-specific. Both drivers return { rows }, so assert just that.
    const versionResult = (await db.execute("select version()")) as {
      rows: { version: string }[];
    };
    const serverVersion =
      versionResult.rows[0]?.version.split(" ").slice(0, 2).join(" ") ?? "unknown";

    const results: CheckResult[] = [
      {
        name: "Database",
        status: "pass",
        detail: `${safeHost(url)} via ${driver} — ${serverVersion}`,
      },
    ];

    // A provisioned-but-unmigrated database is the classic first-deploy failure.
    const { readdirSync } = await import("node:fs");
    const expected = readdirSync("./drizzle").filter((f) => f.endsWith(".sql")).length;

    try {
      const applied = (await db.execute(
        "select count(*)::text as count from drizzle.__drizzle_migrations",
      )) as { rows: { count: string }[] };
      const appliedCount = Number(applied.rows[0]?.count ?? "0");

      results.push(
        appliedCount >= expected
          ? { name: "Migrations", status: "pass", detail: `${String(appliedCount)}/${String(expected)} applied` }
          : {
              name: "Migrations",
              status: "fail",
              detail: `${String(appliedCount)}/${String(expected)} applied`,
              remedy: "pnpm db:migrate",
            },
      );
    } catch {
      results.push({
        name: "Migrations",
        status: "fail",
        detail: "no migration table found",
        remedy: "pnpm db:migrate",
      });
    }

    return results;
  } catch (cause) {
    return [
      {
        name: "Database",
        status: "fail",
        detail: `${safeHost(url)} via ${driver} — ${errorMessage(cause)}`,
        remedy: isLocal(url)
          ? "Local Postgres is not running. Start it with: pnpm db:up"
          : "Check the connection string is the POOLED one and ends with ?sslmode=require",
      },
    ];
  }
}

/* -------------------------------------------------------------------------- */
/* Redis                                                                      */
/* -------------------------------------------------------------------------- */

async function checkRedis(): Promise<CheckResult> {
  const url = readEnv("REDIS_URL");

  if (url === undefined) {
    return { name: "Redis", status: "fail", detail: "REDIS_URL not set", remedy: "docs/SETUP.md §4" };
  }

  const tls = url.startsWith("rediss://");
  const { Redis } = await import("ioredis");
  const client = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: true, connectTimeout: 8_000 });
  // Without a listener, ioredis prints its own stack trace across the report.
  client.on("error", () => undefined);

  try {
    await client.connect();
    const pong = await client.ping();

    return pong === "PONG"
      ? {
          name: "Redis",
          status: "pass",
          detail: `${safeHost(url)} — ${tls ? "TLS" : "plaintext (local)"}`,
        }
      : { name: "Redis", status: "fail", detail: "PING did not return PONG" };
  } catch (cause) {
    return {
      name: "Redis",
      status: "fail",
      detail: `${safeHost(url)} — ${errorMessage(cause)}`,
      remedy: isLocal(url)
        ? "Local Redis is not running. Start it with: pnpm db:up"
        : "Use the rediss:// protocol URL from Upstash, not the REST URL",
    };
  } finally {
    client.disconnect();
  }
}

/* -------------------------------------------------------------------------- */
/* Cloudflare R2                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Full presign → PUT → HEAD → GET → DELETE round trip.
 *
 * This is the highest-value check here: it is the first real exercise of the
 * `requestChecksumCalculation: "WHEN_REQUIRED"` and `signableHeaders` settings
 * in services/storage.ts. Both were derived from documentation and have never
 * met the live service. A 403 on the PUT means that config is wrong.
 */
async function checkR2(): Promise<CheckResult[]> {
  if (
    isPlaceholder(readEnv("R2_ACCOUNT_ID")) ||
    isPlaceholder(readEnv("R2_ACCESS_KEY_ID")) ||
    isPlaceholder(readEnv("R2_SECRET_ACCESS_KEY"))
  ) {
    return [{ name: "R2", status: "skip", detail: "not configured (see docs/SETUP.md §2)" }];
  }

  const storage = await import("../services/storage.js");
  const probe = Buffer.from(`callsheet-verify-${Date.now().toString()}`.padEnd(1024, "."), "utf8");
  let objectKey: string | undefined;

  try {
    const presigned = await storage.generatePresignedUploadUrl({
      userId: "verify-env",
      filename: "probe.mp4",
      contentType: "video/mp4",
      contentLength: probe.byteLength,
    });
    objectKey = presigned.objectKey;

    // Exactly the headers a browser is told to send. If the signature does not
    // match these, real uploads fail the same way.
    const put = await fetch(presigned.uploadUrl, {
      method: "PUT",
      body: probe,
      headers: presigned.requiredHeaders,
      signal: AbortSignal.timeout(20_000),
    });

    if (!put.ok) {
      return [
        {
          name: "R2 upload",
          status: "fail",
          detail: `presigned PUT returned ${String(put.status)}`,
          remedy:
            put.status === 403
              ? "SignatureDoesNotMatch. Check requestChecksumCalculation and signableHeaders in services/storage.ts, and that the API token has Object Read & Write."
              : "Check the bucket name and that the token is scoped to it.",
        },
      ];
    }

    const results: CheckResult[] = [
      { name: "R2 upload", status: "pass", detail: `presigned PUT accepted (${String(probe.byteLength)} B)` },
    ];

    const meta = await storage.getObjectMetadata(objectKey);
    results.push(
      meta?.contentLength === probe.byteLength
        ? { name: "R2 metadata", status: "pass", detail: `HeadObject returned ${String(meta.contentLength)} B` }
        : {
            name: "R2 metadata",
            status: "fail",
            detail: meta === null ? "object not found after upload" : `size mismatch: ${String(meta.contentLength)}`,
          },
    );

    // The worker hands this URL to the platforms, so it has to work.
    const { downloadUrl } = await storage.generatePresignedDownloadUrl(objectKey, 120);
    const get = await fetch(downloadUrl, { signal: AbortSignal.timeout(20_000) });
    const body = Buffer.from(await get.arrayBuffer());

    results.push(
      get.ok && body.equals(probe)
        ? { name: "R2 download", status: "pass", detail: "presigned GET returned identical bytes" }
        : {
            name: "R2 download",
            status: "fail",
            detail: get.ok ? "content did not match what was uploaded" : `presigned GET returned ${String(get.status)}`,
          },
    );

    return results;
  } catch (cause) {
    return [
      {
        name: "R2",
        status: "fail",
        detail: errorMessage(cause),
        remedy: "Verify R2_ACCOUNT_ID, the API token, and that the bucket exists.",
      },
    ];
  } finally {
    // Always clean up, even if an assertion above failed.
    if (objectKey !== undefined) {
      try {
        const storage = await import("../services/storage.js");
        await storage.deleteObject(objectKey);
      } catch {
        console.warn(`  ! Could not delete probe object ${objectKey} — remove it manually.`);
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Report                                                                     */
/* -------------------------------------------------------------------------- */

const ICON: Record<Status, string> = { pass: "✔", fail: "✖", skip: "–" };

function render(results: readonly CheckResult[]): void {
  const width = Math.max(...results.map((r) => r.name.length));

  for (const result of results) {
    console.log(`  ${ICON[result.status]} ${result.name.padEnd(width)}  ${result.detail}`);
    if (result.remedy !== undefined) console.log(`      → ${result.remedy}`);
  }
}

/**
 * Loads config/env.ts once, in isolation.
 *
 * env.ts validates and throws at module evaluation, and the database and
 * storage modules import it transitively. Without this guard a malformed .env
 * takes the whole script down with a stack trace — precisely the situation this
 * script exists to explain.
 */
async function checkConfiguration(): Promise<CheckResult> {
  try {
    await import("../config/env.js");
    return { name: "Configuration", status: "pass", detail: "all variables parsed" };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // env.ts reports every problem at once; keep its list, drop the preamble.
    const issues = message
      .split("\n")
      .filter((line) => line.trim().startsWith("-"))
      .map((line) => line.trim())
      .join("; ");

    return {
      name: "Configuration",
      status: "fail",
      detail: issues === "" ? errorMessage(cause) : issues,
      remedy: "Fix the values above in apps/server/.env, then re-run. See docs/SETUP.md.",
    };
  }
}

async function main(): Promise<void> {
  console.log("\nCallsheet — environment verification\n");

  const results: CheckResult[] = [...checkSecrets()];

  // Redis reads process.env directly, so it works even when env.ts rejects the
  // configuration — useful signal while the rest is still being filled in.
  const configuration = await checkConfiguration();
  results.push(configuration, await checkRedis());

  if (configuration.status === "pass") {
    results.push(...(await checkDatabase()), ...(await checkR2()));
  } else {
    results.push(
      { name: "Database", status: "skip", detail: "blocked by invalid configuration" },
      { name: "R2", status: "skip", detail: "blocked by invalid configuration" },
    );
  }

  results.push(...checkOAuthConfig());

  render(results);

  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;

  console.log(
    `\n  ${String(results.length - failed - skipped)} passed, ${String(failed)} failed, ${String(skipped)} not configured\n`,
  );

  if (skipped > 0 && failed === 0) {
    console.log("  Services marked \"not configured\" are optional until you need them.\n");
  }

  process.exit(failed > 0 ? 1 : 0);
}

await main();
