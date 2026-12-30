import { defineConfig } from "vitest/config";

// Unit tests only: no browser, no database, no running API (a fake upstream is started on a random local port).
// The browser suite (Playwright, local only) is a separate package script and is not part of `pnpm check`.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "server.test.mjs"],
    exclude: ["**/node_modules/**", "**/.next/**"],
  },
});
