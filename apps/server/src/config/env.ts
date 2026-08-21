/**
 * Environment loading and validation.
 *
 * Parsed once at import time and frozen. Every misconfiguration is reported
 * together, at boot, with the variable name — rather than one at a time as each
 * code path happens to be hit in production.
 *
 * Nothing outside this module should read `process.env` directly. The one
 * deliberate exception is `utils/crypto.ts`, which stays self-contained so it
 * can be used from migrations and scripts; this module still asserts the key is
 * valid at startup so a bad deploy dies immediately.
 */

import { z } from "zod";

import { assertEncryptionKeyIsValid } from "../utils/crypto.js";
import { ConfigError } from "../utils/errors.js";

/** R2 hard-caps presigned URL lifetime at 7 days. */
const MAX_PRESIGN_EXPIRY_SECONDS = 604_800;

const envSchema = z.object({
  /* Application ------------------------------------------------------------ */
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  APP_BASE_URL: z.string().min(1),
  CORS_ORIGIN: z.string().min(1).default("http://localhost:3000"),
  LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"])
    .default("info"),

  /* Security --------------------------------------------------------------- */
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters (openssl rand -hex 32)"),
  SESSION_SECRET: z.string().min(32, "must be at least 32 characters"),

  /* Datastores ------------------------------------------------------------- */
  DATABASE_URL: z
    .string()
    .refine(
      (value) => value.startsWith("postgres://") || value.startsWith("postgresql://"),
      "must be a postgres:// or postgresql:// connection string",
    ),
  REDIS_URL: z
    .string()
    .refine(
      (value) => value.startsWith("redis://") || value.startsWith("rediss://"),
      "must be a redis:// or rediss:// connection string",
    ),

  /* Cloudflare R2 ---------------------------------------------------------- */
  R2_ACCOUNT_ID: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  R2_PUBLIC_BASE_URL: z.string().optional(),

  /* Meta ------------------------------------------------------------------- */
  META_APP_ID: z.string().min(1),
  META_APP_SECRET: z.string().min(1),
  META_REDIRECT_URI: z.string().min(1),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/, "must look like v25.0").default("v25.0"),

  /* TikTok ----------------------------------------------------------------- */
  TIKTOK_CLIENT_KEY: z.string().min(1),
  TIKTOK_CLIENT_SECRET: z.string().min(1),
  TIKTOK_REDIRECT_URI: z.string().min(1),

  /* Jobs & uploads --------------------------------------------------------- */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(2),
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(536_870_912),
  PRESIGN_EXPIRY_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PRESIGN_EXPIRY_SECONDS)
    .default(900),
});

export type Env = Readonly<z.infer<typeof envSchema>>;

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const key = issue.path.join(".") || "(root)";
      return `  - ${key}: ${issue.message}`;
    })
    .join("\n");
}

function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    throw new ConfigError(
      `Invalid environment configuration:\n${formatIssues(result.error)}\n\n` +
        "See apps/server/.env.example for the full template.",
    );
  }

  // Belt and braces: crypto.ts validates independently, so assert here too and
  // fail at boot rather than on the first token write.
  assertEncryptionKeyIsValid();

  return Object.freeze(result.data);
}

export const env: Env = loadEnv();

export const isProduction = env.NODE_ENV === "production";
export const isDevelopment = env.NODE_ENV === "development";
export const isTest = env.NODE_ENV === "test";

/** CORS_ORIGIN parsed into a list, so multiple origins can be allowed. */
export const corsOrigins: readonly string[] = env.CORS_ORIGIN.split(",")
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);
