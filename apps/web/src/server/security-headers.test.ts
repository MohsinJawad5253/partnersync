import { describe, expect, it } from "vitest";
import {
  apiSecurityHeaders,
  buildCsp,
  generateNonce,
  pageSecurityHeaders,
  PERMISSIONS_POLICY,
} from "./security-headers";

const directive = (csp: string, name: string) =>
  csp
    .split("; ")
    .find((d) => d === name || d.startsWith(`${name} `))
    ?.slice(name.length)
    .trim();

describe("generateNonce", () => {
  it("is 128 random bits in base64 and different every time", () => {
    const nonces = new Set(Array.from({ length: 200 }, () => generateNonce()));
    expect(nonces.size).toBe(200);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});

describe("buildCsp", () => {
  const production = buildCsp({ nonce: "NONCE", dev: false, upgradeInsecure: true });

  it("allows nothing by default and scripts only from this origin or with the nonce (no strict-dynamic)", () => {
    expect(directive(production, "default-src")).toBe("'none'");
    expect(directive(production, "script-src")).toBe("'self' 'nonce-NONCE'");
    expect(production).not.toContain("strict-dynamic");
    expect(production).not.toContain("unsafe-inline");
    expect(production).not.toContain("unsafe-eval");
  });

  it("styles with the nonce, images from here or data:, calls only to this origin", () => {
    expect(directive(production, "style-src")).toBe("'self' 'nonce-NONCE'");
    expect(directive(production, "img-src")).toBe("'self' data:");
    expect(directive(production, "connect-src")).toBe("'self'");
  });

  it("no framing, no base, forms only here, no plugins, and no third party anywhere", () => {
    expect(directive(production, "frame-ancestors")).toBe("'none'");
    expect(directive(production, "base-uri")).toBe("'none'");
    expect(directive(production, "form-action")).toBe("'self'");
    expect(directive(production, "object-src")).toBe("'none'");
    expect(production).not.toMatch(/https?:|\*/);
    expect(production).toContain("upgrade-insecure-requests");
  });

  it("upgrade-insecure-requests only when asked (never on plain-http local runs)", () => {
    expect(buildCsp({ nonce: "N", dev: false, upgradeInsecure: false })).not.toContain("upgrade");
  });

  it("development adds eval and inline styles for Next.js's overlay, and only there", () => {
    const dev = buildCsp({ nonce: "N", dev: true, upgradeInsecure: false });
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'");
    expect(directive(dev, "style-src")).toBe("'self' 'unsafe-inline'");
  });
});

describe("page and API headers", () => {
  const page = pageSecurityHeaders({ nonce: "N", dev: false, upgradeInsecure: false });
  const api = apiSecurityHeaders();

  it.each([
    ["Cache-Control", "no-store"],
    ["Referrer-Policy", "no-referrer"],
    ["X-Content-Type-Options", "nosniff"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["X-Frame-Options", "DENY"],
    ["Permissions-Policy", PERMISSIONS_POLICY],
  ])("both carry %s", (name, value) => {
    expect(page[name]).toBe(value);
    expect(api[name]).toBe(value);
  });

  it("the page has the nonce policy and is kept out of search engines; the API answer allows nothing", () => {
    expect(page["Content-Security-Policy"]).toContain("'nonce-N'");
    expect(page["X-Robots-Tag"]).toBe("noindex, nofollow");
    expect(api["Content-Security-Policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(api["Cross-Origin-Resource-Policy"]).toBe("same-origin");
  });

  it("asks for no permission that needs a prompt", () => {
    for (const feature of ["camera", "microphone", "geolocation", "payment"]) {
      expect(PERMISSIONS_POLICY).toContain(`${feature}=()`);
    }
  });
});
