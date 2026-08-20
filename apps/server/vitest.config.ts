import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Crypto tests mutate process.env.ENCRYPTION_KEY, so files must not share a
    // process. Forks give each file its own env.
    pool: "forks",
    restoreMocks: true,
  },
});
