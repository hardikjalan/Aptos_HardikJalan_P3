import { defineConfig } from "vitest/config";

// Integration tests against real Postgres (`docker compose up -d postgres` first).
// They create and reset their own database (pricing_test), never touching the app's data.
export default defineConfig({
  test: {
    include: ["test/db/**/*.test.ts"],
    env: {
      NODE_ENV: "test",
      TEST_ADMIN_DATABASE_URL: process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://pricing:pricing@localhost:55432/pricing",
    },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
