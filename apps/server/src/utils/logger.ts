/**
 * Structured logging.
 *
 * The redaction list is the important part: OAuth tokens, R2 credentials and
 * presigned URLs all pass through this process, and a presigned URL in a log
 * line is a working, unauthenticated write credential until it expires.
 */

import { pino, type Logger } from "pino";

import { env, isProduction } from "../config/env.js";

export const logger: Logger = pino({
  level: env.LOG_LEVEL,
  base: { service: "callsheet-server", env: env.NODE_ENV },
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "res.headers['set-cookie']",
      "*.accessToken",
      "*.refreshToken",
      "*.access_token",
      "*.refresh_token",
      "*.clientSecret",
      "*.client_secret",
      "*.password",
      "*.secretAccessKey",
      // A presigned URL carries its own signature in the query string.
      "*.uploadUrl",
      "*.downloadUrl",
    ],
    censor: "[redacted]",
  },
  // Timestamps as ISO strings; every free-tier log viewer renders them sanely.
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label }),
  },
  // Pretty output is a dev nicety only; production stays newline-delimited JSON.
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname,service,env" },
        },
      }),
});

/** Child logger for a subsystem, e.g. `createLogger("jobs:post")`. */
export function createLogger(component: string): Logger {
  return logger.child({ component });
}
