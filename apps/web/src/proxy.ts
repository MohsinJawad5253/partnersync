// Next.js 16 "proxy" file (the new name of `middleware`; https://nextjs.org/docs/app/api-reference/file-conventions/proxy,
// read 2026-12-30). Not the same thing as the API proxy of src/server/api-proxy: this file only adds the security
// headers and the CSP nonce to every PAGE. The API proxy is the route handler at src/app/api/v1/[...path]/route.ts and
// sets its own headers.
import { NextResponse, type NextRequest } from "next/server";
import { getWebConfig } from "./server/env";
import { generateNonce, pageSecurityHeaders } from "./server/security-headers";

export function proxy(request: NextRequest): NextResponse {
  const nonce = generateNonce();
  const headers = pageSecurityHeaders({
    nonce,
    dev: process.env["NODE_ENV"] === "development",
    // Local development is plain http; a hosted deployment is https only (config.ts requires it in production). The
    // configured origin, not the protocol this process sees, because a TLS-terminating front hands us plain http.
    upgradeInsecure: getWebConfig().webOrigin.startsWith("https://"),
  });

  // Next.js reads the nonce from the CSP header of the request when it renders the page.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", headers["Content-Security-Policy"] ?? "");

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}

export const config = {
  // Everything except static assets (headers in next.config.ts) and the API proxy (its own headers).
  matcher: ["/((?!api/v1/|_next/static|_next/image|favicon.ico).*)"],
};
