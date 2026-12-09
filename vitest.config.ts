import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // test/db needs a real Postgres: run with `npm run test:db` (see vitest.db.config.ts).
    exclude: ["test/db/**", "node_modules/**"],
    env: { NODE_ENV: "test" },
    // Property tests and 1,000× determinism loops take a few seconds; on a busy laptop more.
    testTimeout: 30_000,
  },
});
