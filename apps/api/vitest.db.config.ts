import { defineConfig } from "vitest/config";

// Database tests: they create throwaway databases and roles on the local Postgres, so files run one after another.
export default defineConfig({
  test: {
    include: ["src/**/*.db.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
