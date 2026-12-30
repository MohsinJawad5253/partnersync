import { defineConfig } from "vitest/config";

// Unit tests only. Database tests (*.db.test.ts) need Docker and run with `pnpm test:db`.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["**/*.db.test.ts", "**/node_modules/**", "**/dist/**"],
  },
});
