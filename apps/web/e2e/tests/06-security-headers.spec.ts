// What the real browser gets and does with the security headers: every page and a proxied answer carry them; script and
// style the page did not authorise do not run; a link to another site leaves no Referer; nothing but the web origin is
// ever contacted (the fixtures also check that for every test of the suite).
import { startOtherOrigin, type OtherOrigin } from "../support/other-origin";
import {
  ANNOTATION_ALLOW_ORIGIN,
  ANNOTATION_EXPECT_CSP_VIOLATION,
  expect,
  test,
} from "../support/fixtures";
import { heading } from "../support/ui";

const PAGES = [
  "/",
  "/sign-in",
  "/sign-up",
  "/invite",
  "/reset",
  "/orgs",
  "/overview",
  "/members",
  "/invitations",
  "/audit-log",
  "/there-is-no-such-page",
];

function nonceOf(csp: string): string {
  const match = /script-src[^;]*'nonce-([A-Za-z0-9+/=_-]{16,})'/.exec(csp);
  expect(match, `a script nonce in: ${csp.slice(0, 120)}`).not.toBeNull();
  return match?.[1] ?? "";
}

function expectSecurityHeaders(headers: Record<string, string>, what: string): void {
  expect(headers["referrer-policy"], `${what}: Referrer-Policy`).toBe("no-referrer");
  expect(headers["cache-control"], `${what}: Cache-Control`).toContain("no-store");
  expect(headers["x-content-type-options"], `${what}: nosniff`).toBe("nosniff");
  expect(headers["cross-origin-opener-policy"], `${what}: COOP`).toBe("same-origin");
  expect(headers["permissions-policy"], `${what}: Permissions-Policy`).toBeTruthy();
  expect(headers["x-frame-options"], `${what}: X-Frame-Options`).toBe("DENY");
}

test("every page carries a CSP with a fresh nonce and the other security headers", async ({
  openVisitor,
}) => {
  const visitor = await openVisitor({ label: "visitor" });
  const nonces = new Set<string>();
  for (const path of PAGES) {
    const response = await visitor.page.goto(path);
    expect(response, path).not.toBeNull();
    const headers = response?.headers() ?? {};
    const csp = headers["content-security-policy"] ?? "";
    for (const directive of [
      "default-src 'none'",
      "frame-ancestors 'none'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "img-src 'self' data:",
    ]) {
      expect(csp, `${path}: CSP has ${directive}`).toContain(directive);
    }
    expect(csp, `${path}: no unsafe-inline or unsafe-eval in script-src`).not.toMatch(
      /script-src[^;]*'unsafe-(inline|eval)'/,
    );
    nonces.add(nonceOf(csp));
    expectSecurityHeaders(headers, path);
    expect(headers["x-robots-tag"], `${path}: noindex`).toContain("noindex");
  }
  // A new nonce for every request (the same page twice gives two different values).
  expect(nonces.size).toBe(PAGES.length);
  const again = await visitor.page.goto("/sign-in");
  expect(nonces.has(nonceOf(again?.headers()["content-security-policy"] ?? ""))).toBe(false);
});

test("a proxied API answer carries the security headers too, and the proxy's own refusals do", async ({
  openVisitor,
}) => {
  const visitor = await openVisitor({ label: "visitor" });
  await visitor.page.goto("/sign-in");
  const answers = await visitor.page.evaluate(async () => {
    const paths = [
      "/api/v1/auth/get-session", // allowed: 200
      "/api/v1/me", // allowed, not signed in: 401 from the API
      "/api/v1/openapi.json", // not on the allowlist: the proxy's own 404
    ];
    const out: { path: string; status: number; headers: Record<string, string> }[] = [];
    for (const path of paths) {
      const response = await fetch(path, { credentials: "same-origin" });
      out.push({ path, status: response.status, headers: Object.fromEntries(response.headers) });
    }
    return out;
  });
  expect(answers.map((a) => a.status)).toEqual([200, 401, 404]);
  for (const answer of answers) {
    expectSecurityHeaders(answer.headers, answer.path);
    expect(answer.headers["content-security-policy"], `${answer.path}: CSP`).toContain(
      "default-src 'none'",
    );
    expect(answer.headers["content-type"], `${answer.path}: JSON`).toContain("application/json");
    expect(answer.headers["x-powered-by"], `${answer.path}: no X-Powered-By`).toBeUndefined();
    expect(answer.headers["server"], `${answer.path}: no Server header`).toBeUndefined();
  }

  // The static stylesheet the pages load is served with nosniff and no Referer policy leak either.
  const href = await visitor.page.evaluate(
    () => document.querySelector<HTMLLinkElement>("link[rel=stylesheet]")?.href ?? "",
  );
  expect(href).toContain("/_next/static/");
  const asset = await visitor.page.request.get(href);
  expect(asset.headers()["x-content-type-options"]).toBe("nosniff");
  expect(asset.headers()["referrer-policy"]).toBe("no-referrer");
});

test("script, inline handlers and style that the page did not authorise do not run, and the browser reports each", async ({
  openVisitor,
}) => {
  test.info().annotations.push({ type: ANNOTATION_EXPECT_CSP_VIOLATION });
  const visitor = await openVisitor({ label: "visitor" });
  const { page } = visitor;
  await page.goto("/sign-in");
  await expect(heading(page, "Sign in")).toBeVisible();

  type Probe = Window & { __violations?: string[]; __injected?: string; __handler?: string };
  await page.evaluate(() => {
    const probe = window as Probe;
    probe.__violations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      probe.__violations?.push(event.effectiveDirective);
    });
  });

  // 1. An inline <script> without the nonce.
  await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.__injected = 'ran'";
    document.body.appendChild(script);
  });
  // 2. An inline event handler attribute.
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.setAttribute("onclick", "window.__handler = 'ran'");
    button.textContent = "injected";
    document.body.appendChild(button);
    button.click();
  });
  // 3. An inline <style> element and an inline style attribute without the nonce.
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = "h1 { display: none !important }";
    document.head.appendChild(style);
    document.querySelector("main")?.setAttribute("style", "display: none");
  });

  const outcome = await page.evaluate(() => ({
    injected: (window as Probe).__injected ?? null,
    handler: (window as Probe).__handler ?? null,
    violations: (window as Probe).__violations ?? [],
    headingDisplay: getComputedStyle(document.querySelector("h1") as Element).display,
    mainDisplay: getComputedStyle(document.querySelector("main") as Element).display,
  }));
  expect(outcome.injected, "the injected inline script did not run").toBeNull();
  expect(outcome.handler, "the injected inline handler did not run").toBeNull();
  expect(outcome.headingDisplay, "the injected <style> was not applied").not.toBe("none");
  expect(outcome.mainDisplay, "the injected style attribute was not applied").not.toBe("none");
  expect(outcome.violations).toEqual(
    expect.arrayContaining([
      "script-src-elem",
      "script-src-attr",
      "style-src-elem",
      "style-src-attr",
    ]),
  );
  // The browser also reported them in its console (what a developer or a report-collector would see).
  await expect.poll(() => visitor.cspViolations.length).toBeGreaterThanOrEqual(3);
  // The app itself still works after the attempts.
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("a link from the app to another site sends no Referer and no Origin; no request goes anywhere but the web origin", async ({
  openVisitor,
}) => {
  const other: OtherOrigin = await startOtherOrigin();
  try {
    test.info().annotations.push({ type: ANNOTATION_ALLOW_ORIGIN, description: other.origin });
    const visitor = await openVisitor({ label: "visitor" });
    const { page } = visitor;
    await page.goto("/sign-in");
    await page.evaluate((target) => {
      const link = document.createElement("a");
      link.href = `${target}/landing`;
      link.textContent = "another site";
      link.id = "outbound";
      document.body.appendChild(link);
    }, other.origin);
    await page.locator("#outbound").click();
    await page.waitForURL(`${other.origin}/landing`);
    const landing = other.seen.find((r) => r.path === "/landing");
    expect(landing, "the other site was reached").toBeDefined();
    expect(landing?.headers["referer"], "no Referer").toBeUndefined();
    expect(landing?.headers["origin"], "no Origin").toBeUndefined();
  } finally {
    await other.close();
  }
});
