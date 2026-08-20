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

import { corsOrigins, env, isProduction } from "./config/env.js";
import { closePostQueue, pingRedis } from "./jobs/postQueue.js";
import { ALLOWED_UPLOAD_CONTENT_TYPES, closeStorageClient, generatePresignedUploadUrl } from "./services/storage.js";
import { NotFoundError, ValidationError, isAppError, toError } from "./utils/errors.js";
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
  const redisOk = await pingRedis();
  res.status(redisOk ? 200 : 503).json({
    status: redisOk ? "ok" : "degraded",
    redis: redisOk ? "ok" : "unreachable",
  });
});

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

  // TODO(phase-2): SECURITY — replace with the authenticated session user.
  // This endpoint MUST NOT ship without auth: `userId` scopes the object key,
  // so an unauthenticated caller can currently write into any user's prefix and
  // consume the storage quota.
  const userId = "dev-user";

  const presigned = await generatePresignedUploadUrl({
    userId,
    filename: parsed.data.filename,
    contentType: parsed.data.contentType,
    contentLength: parsed.data.contentLength,
  });

  res.status(201).json(presigned);
});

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
