/**
 * API entrypoint.
 *
 * This process serves HTTP only. Job processing lives in `worker.ts` as a
 * separate process, so restarting the API cannot interrupt a publish in flight.
 */

// Must be first: populates process.env before ./config/env.js is evaluated.
import "dotenv/config";

import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { z } from "zod";

import { corsOrigins, env, isDevelopment, isProduction } from "./config/env.js";
import { closeDatabase, pingDatabase } from "./db/index.js";
import { ensureDevelopmentUser } from "./db/seed.js";
import { closePostQueue, pingRedis } from "./jobs/postQueue.js";
import { authRouter } from "./routes/auth/index.js";
import { closeOAuthStateStore } from "./routes/auth/oauthState.js";
import { createMediaAsset } from "./services/mediaRepository.js";
import { ALLOWED_UPLOAD_CONTENT_TYPES, closeStorageClient, generatePresignedUploadUrl } from "./services/storage.js";
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  isAppError,
  toError,
} from "./utils/errors.js";
import { logger } from "./utils/logger.js";

const app = express();

// Behind a proxy on every free-tier host; needed for correct client IPs.
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(helmet());
// Spread: `cors` types the origin list as mutable.
app.use(cors({ origin: [...corsOrigins], credentials: true }));
// Only JSON metadata reaches this server — video bytes go straight to R2 — so a
// small body limit is both safe and a cheap DoS guard.
app.use(express.json({ limit: "1mb" }));

/* -------------------------------------------------------------------------- */
/* Health                                                                     */
/* -------------------------------------------------------------------------- */

app.get("/healthz", (_req: Request, res: Response) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

/** Readiness: checks the dependencies this process actually needs. */
app.get("/readyz", async (_req: Request, res: Response) => {
  const [redisOk, dbOk] = await Promise.all([pingRedis(), pingDatabase()]);
  const ready = redisOk && dbOk;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ok" : "degraded",
    redis: redisOk ? "ok" : "unreachable",
    database: dbOk ? "ok" : "unreachable",
  });
});

/* -------------------------------------------------------------------------- */
/* OAuth                                                                      */
/* -------------------------------------------------------------------------- */

app.use("/api/auth", authRouter);

/* -------------------------------------------------------------------------- */
/* Uploads                                                                    */
/* -------------------------------------------------------------------------- */

const presignRequestSchema = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.enum(ALLOWED_UPLOAD_CONTENT_TYPES),
  contentLength: z.number().int().positive(),
});

/**
 * Issues a presigned URL for a direct-to-R2 upload.
 *
 * Express 5 propagates async errors automatically, so no try/catch wrapper.
 */
app.post("/api/uploads/presign", async (req: Request, res: Response) => {
  const parsed = presignRequestSchema.safeParse(req.body);

  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  }

  // TODO(phase-3): SECURITY — replace with the authenticated session user.
  // This endpoint MUST NOT ship without auth: `userId` scopes the object key
  // AND owns the media row, so an unauthenticated caller can currently write
  // into any user's prefix and consume the storage quota.
  const userId = await resolveRequestUserId();

  // Presign first: validation rejects an oversized or unsupported file here,
  // before anything is written, so a bad request leaves no orphan row behind.
  const presigned = await generatePresignedUploadUrl({
    userId,
    filename: parsed.data.filename,
    contentType: parsed.data.contentType,
    contentLength: parsed.data.contentLength,
  });

  // Recorded as `pending_upload`: the row exists before the bytes do, so an
  // abandoned upload is still discoverable instead of becoming an orphan object
  // in R2 that nothing references.
  const asset = await createMediaAsset({
    userId,
    objectKey: presigned.objectKey,
    contentType: parsed.data.contentType,
    fileSizeBytes: parsed.data.contentLength,
  });

  res.status(201).json({ ...presigned, mediaAssetId: asset.id });
});

/**
 * Resolves the acting user.
 *
 * Development seeds and reuses a single local user so the schema is exercisable
 * end to end. Any other environment has no way to identify a caller yet, and
 * must fail loudly rather than inventing one.
 */
async function resolveRequestUserId(): Promise<string> {
  if (isDevelopment) return ensureDevelopmentUser();

  throw new UnauthorizedError(
    "Authentication is not implemented yet, so uploads are disabled outside development.",
  );
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

app.use((req: Request, _res: Response, next: NextFunction) => {
  next(new NotFoundError(`No route for ${req.method} ${req.path}`));
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const error = toError(err);
  const appError = isAppError(error) ? error : null;
  const statusCode = appError?.statusCode ?? 500;

  logger.error(
    { method: req.method, path: req.path, statusCode, err: error },
    "Request failed",
  );

  // Only `expose`d messages reach the client. Everything else — storage
  // internals, crypto failures, stack traces — stays in the logs.
  const message =
    appError?.expose === true ? appError.message : "An unexpected error occurred";

  res.status(statusCode).json({
    error: {
      code: appError?.code ?? "INTERNAL_ERROR",
      message,
    },
  });
});

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

const server = app.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, env: env.NODE_ENV, production: isProduction },
    "API server listening",
  );
});

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, "Shutting down API server");

  server.close(() => {
    logger.info("HTTP server closed");
  });

  try {
    await closePostQueue();
    await closeOAuthStateStore();
    await closeDatabase();
    closeStorageClient();
  } catch (error) {
    logger.error({ err: toError(error) }, "Error during shutdown");
  }

  process.exit(0);
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));

process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: toError(reason) }, "Unhandled promise rejection");
  process.exit(1);
});

export { app };
