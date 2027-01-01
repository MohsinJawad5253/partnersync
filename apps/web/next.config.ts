// Next.js 16.5.3 configuration (docs: https://nextjs.org/docs/app/api-reference/config/next-config-js, read 2026-12-30).
//
// Page security headers (CSP with a per-request nonce, no-store, no-referrer, ...) are set per request in
// src/proxy.ts (the file convention that replaced `middleware` in Next.js 16). Only the static assets below are
// handled here, because proxy.ts does not run for `/_next/static`.
import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // No `X-Powered-By: Next.js`.
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/_next/static/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default config;
