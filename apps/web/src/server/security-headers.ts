// Security headers of every page and every proxied response (P1-12). Pure: no I/O, no environment.
//
// Nonce-based CSP the Next.js way (https://nextjs.org/docs/app/guides/content-security-policy, read 2026-12-30): the
// proxy file (src/proxy.ts) makes a fresh nonce per request and puts the policy on the REQUEST headers too, so Next.js
// finds the nonce and attaches it to its own scripts and styles. All pages are rendered dynamically for that reason.
//
// Policy: nothing from anywhere else (`default-src 'none'`), scripts only from this origin's own files or with the nonce
// (no `'strict-dynamic'`: the browser suite showed that with it Chromium also runs an inline script that a running script
// creates without a nonce, which the owner's requirement forbids; this origin's own chunk files are covered by `'self'`),
// styles from this origin plus Next's nonce'd inline ones, images from this origin or
// `data:`, `connect-src 'self'` (the same-origin proxy is the only thing the page can call), no framing, no `<base>`,
// forms only to this origin, no plugins. No third-party scripts, fonts, analytics or CDN assets exist or are allowed.
import { randomBytes } from "node:crypto";

export interface PageHeaderOptions {
  nonce: string;
  /** `next dev` needs `'unsafe-eval'` (React) and inline styles; production never does. */
  dev: boolean;
  /** Only when the page itself is served over https: on plain http (local) it would break every sub-request. */
  upgradeInsecure: boolean;
}

/** 128 random bits, base64 (the format CSP nonces use). */
export function generateNonce(): string {
  return randomBytes(16).toString("base64");
}

export function buildCsp({ nonce, dev, upgradeInsecure }: PageHeaderOptions): string {
  const directives = [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-eval'" : ""}`,
    dev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ];
  if (upgradeInsecure) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** What the browser may use: nothing that needs a permission prompt. */
export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";

/** Headers every response carries, pages and proxied API answers alike. */
const COMMON: Readonly<Record<string, string>> = Object.freeze({
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": PERMISSIONS_POLICY,
  // Old browsers that ignore `frame-ancestors`.
  "X-Frame-Options": "DENY",
});

/** Headers of an HTML page. */
export function pageSecurityHeaders(options: PageHeaderOptions): Record<string, string> {
  return {
    ...COMMON,
    "Content-Security-Policy": buildCsp(options),
    // A private application: keep it out of search engines.
    "X-Robots-Tag": "noindex, nofollow",
  };
}

/** Headers of a proxied (JSON) response. A JSON body needs no script, style or image, and nobody may embed it. */
export function apiSecurityHeaders(): Record<string, string> {
  return {
    ...COMMON,
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}
