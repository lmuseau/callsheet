/**
 * drizzle-kit configuration.
 *
 * Only drizzle-kit loads this — the running application never imports it. It
 * lives beside the schema rather than at the package root, so every db:* script
 * passes --config explicitly, and tsconfig.build.json excludes it from dist/.
 *
 * dotenv is imported here because drizzle-kit runs this file in its own process,
 * outside the app's normal boot path, so nothing else has populated DATABASE_URL.
 */

import "dotenv/config";

import { defineConfig } from "drizzle-kit";

const url = process.env["DATABASE_URL"];

if (url === undefined || url === "") {
  throw new Error(
    "DATABASE_URL is not set. Copy apps/server/.env.example to .env and fill it in before running any db:* script.",
  );
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  // Migrations are source, not build output: they are committed and applied in
  // order, so this directory must stay in version control.
  out: "./drizzle",
  dbCredentials: { url },
  // Surfaces destructive operations in the generated SQL rather than letting
  // drizzle-kit quietly decide for us.
  verbose: true,
  strict: true,
});
