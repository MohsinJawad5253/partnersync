// Fixtures of the browser suite. A "visitor" is one person in one browser context (own cookies, own storage, own
// made-up network address for the per-visitor rate limits) with every request and every browser complaint recorded.
// After each passing test the suite checks, for every visitor of that test:
//   - no request left the web origin (no third party, no CDN, nothing else), unless the test says it expects one;
//   - the browser reported no Content-Security-Policy violation and no uncaught error, unless the test says so.
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { newVisitorAddress, ProxyClient, VISITOR_HEADER } from "./api-client";
import { readState, screenshotDir, type E2eState, type PersonState } from "./state";

export interface SeenRequest {
  url: string;
  method: string;
  resourceType: string;
}

export interface Visitor {
  label: string;
  context: BrowserContext;
  page: Page;
  /** The made-up address the web server tells the API for this visitor (null: the server uses the socket). */
  ip: string | null;
  origin: string;
  requests: SeenRequest[];
  cspViolations: string[];
  errors: string[];
  /** Signs the person in through the API (cookie into this context). The sign-in page itself has its own tests. */
  loginAs(person: PersonState): Promise<void>;
  newPage(): Promise<Page>;
}

export interface VisitorOptions {
  label?: string;
  /** `socket` selects the web server that takes the visitor's address from the TCP socket (rate-limit test only). */
  server?: "main" | "socket";
  colorScheme?: "light" | "dark";
}

export interface ShotOptions {
  scheme?: "light" | "dark";
  /** Default true. A page with a modal dialog is shot as the window shows it (the backdrop covers the window only). */
  fullPage?: boolean;
}

interface Fixtures {
  state: E2eState;
  openVisitor: (options?: VisitorOptions) => Promise<Visitor>;
  /** Saves a full-page screenshot to the screenshots folder (outside the repository). */
  shot: (page: Page, name: string, options?: ShotOptions) => Promise<string>;
  viewportName: string;
}

export const ANNOTATION_ALLOW_ORIGIN = "allow-origin";
export const ANNOTATION_EXPECT_CSP_VIOLATION = "expect-csp-violation";

function viewportLabel(testInfo: TestInfo): string {
  const size = testInfo.project.use.viewport;
  return testInfo.project.name === "phone" || (size?.width ?? 1280) < 600
    ? `phone-${size?.width ?? 390}`
    : `desktop-${size?.width ?? 1280}`;
}

export const test = base.extend<Fixtures>({
  // (Playwright's fixture functions take the value-providing callback second; it is called `run` here because ESLint's
  // React Hooks rule reads a function called `use` as a hook. Playwright needs the destructuring pattern in the first
  // parameter to know what a fixture depends on, even when that is nothing.)
  // eslint-disable-next-line no-empty-pattern
  state: async ({}, run) => {
    await run(readState());
  },

  // eslint-disable-next-line no-empty-pattern
  viewportName: async ({}, run, testInfo) => {
    await run(viewportLabel(testInfo));
  },

  openVisitor: async ({ browser, state }, run, testInfo) => {
    const visitors: Visitor[] = [];
    const projectUse = testInfo.project.use;

    const open = async (options: VisitorOptions = {}): Promise<Visitor> => {
      const origin = options.server === "socket" ? state.socketWeb : state.web;
      const ip = options.server === "socket" ? null : newVisitorAddress();
      const label = options.label ?? `visitor${visitors.length + 1}`;
      const context = await browser.newContext({
        baseURL: origin,
        ...(projectUse.viewport !== undefined ? { viewport: projectUse.viewport } : {}),
        ...(projectUse.deviceScaleFactor !== undefined
          ? { deviceScaleFactor: projectUse.deviceScaleFactor }
          : {}),
        ...(projectUse.isMobile !== undefined ? { isMobile: projectUse.isMobile } : {}),
        ...(projectUse.hasTouch !== undefined ? { hasTouch: projectUse.hasTouch } : {}),
        locale: "en-GB",
        timezoneId: "UTC",
        colorScheme: options.colorScheme ?? "light",
        permissions: ["clipboard-read", "clipboard-write"],
        extraHTTPHeaders: ip === null ? {} : { [VISITOR_HEADER]: ip },
      });
      const requests: SeenRequest[] = [];
      const cspViolations: string[] = [];
      const errors: string[] = [];
      context.on("request", (request) => {
        requests.push({
          url: request.url(),
          method: request.method(),
          resourceType: request.resourceType(),
        });
      });
      context.on("page", (page) => {
        page.on("console", (message) => {
          if (message.type() !== "error" && message.type() !== "warning") return;
          const text = message.text();
          if (/content security policy|violates the following/i.test(text)) {
            cspViolations.push(text.slice(0, 300));
          } else if (message.type() === "error" && /hydrat|minified react error/i.test(text)) {
            errors.push(text.slice(0, 300));
          }
        });
        page.on("pageerror", (error) => errors.push(`uncaught: ${error.message.slice(0, 300)}`));
      });
      const newPage = async () => context.newPage();
      const page = await newPage();
      const visitor: Visitor = {
        label,
        context,
        page,
        ip,
        origin,
        requests,
        cspViolations,
        errors,
        newPage,
        async loginAs(person) {
          const client = new ProxyClient(origin, { visitor: ip });
          ProxyClient.expect(await client.signIn(person.email, person.password), 200, "sign in");
          await context.addCookies(client.cookiesForBrowser());
        },
      };
      visitors.push(visitor);
      return visitor;
    };

    try {
      await run(open);
    } finally {
      const passed = testInfo.status === testInfo.expectedStatus;
      const allowed = new Set([
        state.web,
        state.socketWeb,
        ...testInfo.annotations
          .filter((a) => a.type === ANNOTATION_ALLOW_ORIGIN && a.description !== undefined)
          .map((a) => a.description as string),
      ]);
      const expectCsp = testInfo.annotations.some(
        (a) => a.type === ANNOTATION_EXPECT_CSP_VIOLATION,
      );
      const foreign: string[] = [];
      for (const visitor of visitors) {
        for (const request of visitor.requests) {
          const url = new URL(request.url);
          if (["data:", "blob:", "about:"].includes(url.protocol)) continue;
          if (!allowed.has(url.origin))
            foreign.push(`${visitor.label}: ${request.method} ${url.origin}`);
        }
      }
      const violations = expectCsp ? [] : visitors.flatMap((v) => v.cspViolations);
      const errors = visitors.flatMap((v) => v.errors);
      for (const visitor of visitors) await visitor.context.close().catch(() => undefined);
      if (passed) {
        expect(foreign, "requests that left the web origin").toEqual([]);
        expect(violations, "Content-Security-Policy violations reported by the browser").toEqual(
          [],
        );
        expect(errors, "uncaught errors in the page").toEqual([]);
      }
    }
  },

  shot: async ({ viewportName }, run) => {
    const dir = screenshotDir();
    mkdirSync(dir, { recursive: true });
    await run(async (page, name, options = {}) => {
      const scheme = options.scheme ?? "light";
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const file = path.join(dir, `${name}__${viewportName}__${scheme}.png`);
      await page.screenshot({
        path: file,
        fullPage: options.fullPage ?? true,
        animations: "disabled",
      });
      await page.emulateMedia({ colorScheme: "light" });
      return file;
    });
  },
});

export { expect };
