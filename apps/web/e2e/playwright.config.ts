// The browser suite (P1-12 part 3). LOCAL ONLY: it is not part of `pnpm check` and not in CI. Run `pnpm build` first, then
// `pnpm test:e2e`. It needs the local Postgres (docker compose up -d) and a Chromium-based browser: Brave by default, or the
// executable named in E2E_BROWSER_PATH. The suite never downloads a browser. See e2e/README.md.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { browserPath } from "./support/state";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  testDir: path.join(here, "tests"),
  outputDir: path.join(here, "../test-results/artifacts"),
  globalSetup: path.join(here, "support/global-setup.ts"),
  // One worker, in order: the tests share one API process (its rate limits are per process) and two organisations, and
  // each test makes its own people, so they do not depend on each other but they should not race.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    ["html", { outputFolder: path.join(here, "../playwright-report"), open: "never" }],
  ],
  use: {
    browserName: "chromium",
    headless: true,
    launchOptions: { executablePath: browserPath() },
    locale: "en-GB",
    timezoneId: "UTC",
    trace: "off",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    {
      name: "phone",
      use: {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
