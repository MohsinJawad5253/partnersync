# 0026 Web proxy, per-visitor rate limits and browser security

- Status: proposed (the owner reviews it with pull request C)
- Date: 2026-12-30

## Context

`apps/web` (Next.js) holds no business logic and no database access. The browser talks only to the web origin; a same-origin proxy forwards a short list of calls to the API. The API's rate limits (ADR 0025) are keyed on the address Express reports. Behind the proxy every visitor would share the proxy's address, so one visitor could lock everyone out, and trusting an `X-Forwarded-For` header from the browser would let a visitor pick any address and bypass the limits. ADR 0025 already says proxy headers are trusted only when configured (`TRUST_PROXY` hop count, default off). That stays as it is.

## Decision

### The proxy

- One route handler under `/api/v1/*` forwards to one fixed `API_BASE_URL` read from the environment at startup. It forwards only an allowlist of 19 (method, path) pairs. Paths are matched exactly (no `%`, backslash, dot segment or trailing slash). Everything else gets the contract 404.
- Upstream redirects are never followed or passed on (502). Request and response headers pass by allowlist. `set-auth-token` and `location` never reach the browser. Every proxied response is `no-store`.
- Cookies: the API's session cookie passes through with `Domain` removed (host-only), `HttpOnly` added, `SameSite` Lax (or Strict; never None), and `Secure` in production.
- CSRF: `POST`, `PATCH` and `DELETE` need `Origin` equal to `WEB_ORIGIN`, and `Sec-Fetch-Site`, when present, must be `same-origin`. The proxy sends `Origin: WEB_ORIGIN` upstream, so the API's own trusted-origin check still applies. `WEB_ORIGIN` must be in the API's `TRUSTED_ORIGINS`.

### The visitor address

- The web server and the API share a secret, `PROXY_SHARED_SECRET` (at least 32 bytes; never in the repo). The proxy sends the API `x-ps-proxy-secret` and `x-ps-client-ip`. The API uses `x-ps-client-ip` for rate-limit keys only when the secret matches (constant-time compare) and the value is one valid IP address. Otherwise it uses its own `req.ip`: a shared bucket, which fails safe.
- The proxy never forwards a visitor's own `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or `x-ps-*` headers.
- Where the address comes from is `CLIENT_IP_SOURCE`: `socket` (the TCP peer of the web server; `server.mjs` strips visitor forwarding headers and writes the real peer address, because Next 16.5.3 lets a client-supplied `x-forwarded-for` win) or `header:<name>` (one header that a hosting platform sets and a visitor cannot forge). **Which platform and header is unverified** until a deployment is chosen; a platform that cannot run `server.mjs` must use `header:` mode.

### Browser rules

- Invitation and reset tokens travel in the URL fragment, are read once, removed from the address bar and kept in memory only.
- Content-Security-Policy with a per-request nonce and **without** `'strict-dynamic'` (the browser suite showed that `'strict-dynamic'` lets a script created by a nonced script run without a nonce), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'`, no third-party scripts, fonts or requests.
- The selected organisation id (not secret) is kept in `localStorage` and broadcast so other tabs clear their data. Switching organisation aborts in-flight requests, wipes the previous organisation's data and ignores late answers (a generation counter).
- Browser tests (Playwright with the Brave already on the owner's Mac, `executablePath`, no browser download) run locally with `pnpm test:e2e`. They are not in CI: a CI job needs a decision about a browser on the runner.

## Consequences

- One shared secret to set in two places on a hosted deployment. A wrong or missing secret means all visitors share one rate-limit bucket, not a security hole.
- 19 allowlist entries to maintain when the API gains a route the web needs. There is no automatic comparison with the API's declared routes (`apps/web` cannot import the API): a unit test in the web app fixes the list at 19 pairs, so a change must be made on purpose, and the browser suite exercises each page against the real API.
- The browser tests need `pnpm build` first and the local Postgres.
- Dev-only dependencies: `@playwright/test` (Apache-2.0) and `@axe-core/playwright` with `axe-core` (MPL-2.0, file-level copyleft, used unmodified and not distributed). The owner decides whether MPL-2.0 is acceptable.
