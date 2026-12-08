import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // test/db needs a real Postgres: run with `npm run test:db` (see vitest.db.config.ts).
    exclude: ["test/db/**", "node_modules/**"],
    env: { NODE_ENV: "test" },
  },
});
