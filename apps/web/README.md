# @partnersync/web

The web app (Next.js 16.5.3 App Router, React 19.3.1, TypeScript strict). **No business logic and no database access here** (CLAUDE.md): every decision is the API's (`apps/api`). The pages show what the API answers and display its refusals. Hiding a button is a courtesy; the API is the authority. ESLint fails the build if `apps/web` imports `pg`, `@partnersync/db` or `@partnersync/api` (`eslint.config.js`, tested in `tools/lint-rules.test.mjs`). It may import `@partnersync/contracts` (schemas and types) and, for part 2, `can()` from `@partnersync/domain` to decide what to SHOW.

P1-12 is built in three parts. This file describes part 1 (scaffold, proxy, security, auth pages) and says what parts 2 and 3 add.

## Run it

```sh
source scripts/dev-env.sh && pnpm install
pnpm --filter @partnersync/web build
# the same variables as the API (see .env.example); PS_ENV=development for a local run on http://localhost
PS_ENV=development API_BASE_URL=http://localhost:4000 WEB_ORIGIN=http://localhost:3000 \
  CLIENT_IP_SOURCE=socket PROXY_SHARED_SECRET=<the same value as the API's> \
  pnpm --filter @partnersync/web start        # NODE_ENV=production node server.mjs, listens on 127.0.0.1:3000
# development with reload (no visitor address is sent, so every visitor shares one rate-limit allowance):
pnpm --filter @partnersync/web dev
```

`WEB_ORIGIN` must also be in the API's `TRUSTED_ORIGINS`, and `PROXY_SHARED_SECRET` must be the API's value, or no visitor address is believed.

## Configuration (`src/config.ts`)

`loadWebConfig(env)` is pure. A bad value stops the server with a message that names the variable and the rule and never the value. Unset and empty are the same. It is read lazily (`src/server/env.ts`), because `next build` imports every route and must not need runtime secrets; the check runs when the server starts (`src/instrumentation.ts` → `src/server/startup-check.ts`).

| Variable               | Meaning                                                                                                                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PS_ENV`               | `development`, `test` or `production`. Unset: `NODE_ENV` decides, so a built app (`next start` sets `NODE_ENV=production`) is strict, and a hosted instance that forgets `PS_ENV` is strict. A local run of the built app sets `PS_ENV=development`. |
| `API_BASE_URL`         | The ONE upstream: an http(s) origin, no path, no trailing slash. https in production. Never taken from a request. Default (not production): `http://localhost:4000`.                                                                                 |
| `WEB_ORIGIN`           | The origin the browser uses for this app. https in production. Default (not production): `http://localhost:3000`.                                                                                                                                    |
| `CLIENT_IP_SOURCE`     | `socket` or `header:<name>` (see "Per-visitor rate limits"). Default `socket`. A header name may not be `cookie`, `authorization`, `origin`, `host`, `referer`, `user-agent` or `x-ps-*`.                                                            |
| `PROXY_SHARED_SECRET`  | Sent to the API in `x-ps-proxy-secret`. Production: at least 32 bytes, not repetitive. Not production: optional; with none, no visitor address is sent.                                                                                              |
| `WEB_PORT`, `WEB_HOST` | Where `server.mjs` listens (default `3000` and `127.0.0.1`). Not `PORT`: that is the API's in `.env.example`.                                                                                                                                        |

In production (`PS_ENV=production`, or `NODE_ENV=production` with no `PS_ENV`) the server refuses to start without `API_BASE_URL`, `WEB_ORIGIN`, `CLIENT_IP_SOURCE` and `PROXY_SHARED_SECRET`: it prints the problems and exits with status 1 (checked on the built app, 2026-12-30). Next.js 16.5.3 catches an error thrown from `register()` and keeps serving, so `startup-check.ts` ends the process itself.

## Layout (for parts 2 and 3)

```
apps/web
  server.mjs                custom Node server: stamps the TCP peer address (CLIENT_IP_SOURCE=socket); tested by server.test.mjs
  next.config.ts            static-asset headers only
  src/proxy.ts              Next.js 16 "proxy" file (was middleware): CSP nonce and security headers on every PAGE
  src/instrumentation.ts    start-up check
  src/config.ts             zod configuration
  src/server/               server-only code: env, redact, log, security-headers, startup-check
  src/server/api-proxy/     the same-origin API proxy: allowlist, cookies, client-address, errors, proxy (the logic)
  src/app/api/v1/[...path]/route.ts   the route handler: supplies configuration to proxy.ts, nothing else
  src/app/layout.tsx        skip link, landmarks, live region, `connection()` (dynamic rendering)
  src/app/(auth)/           sign-in, sign-up, invite, reset
  src/app/(app)/orgs/       PLACEHOLDER for part 2 (lists organisations so sign-in has somewhere to land)
  src/app/page.tsx          home: session check, then /orgs or /sign-in
  src/components/           ui.tsx (PageHeading, Notice, Field, SubmitButton), live-region.tsx, sign-out-button.tsx
  src/lib/                  api.ts (typed client), fragment-token.ts, pending-invitation.ts, use-*.ts hooks,
                            messages.ts, invite-messages.ts, validation.ts, labels.ts
  src/test-support/         fake upstream (a real local HTTP server) for the proxy tests
```

Part 2 builds on: `src/lib/api.ts` (pass `orgId` explicitly: that is the ONLY thing that sets `X-Organization-Id`), `useAbortScope`, `components/ui.tsx`, `components/live-region.tsx` (`useAnnounce()` for "Link copied" and the organisation switch), `components/sign-out-button.tsx` (`onSignedOut` is the hook for the cross-tab broadcast), and replaces `src/app/(app)/orgs/page.tsx`. Part 3 starts `apps/api` (built) and `node server.mjs` against a throwaway database; the production and `PS_ENV=development` combination above is how to run the built app on `http://localhost`.

### Adding a proxied route

1. The API declares it (`apps/api`). 2. Add one entry to `PROXY_ROUTES` in `src/server/api-proxy/allowlist.ts` (method, pattern, parameter shapes, allowed query keys). 3. Add its case to `proxy.test.ts`. Nothing else is forwarded: the proxy answers every other path with its own 404.

## The same-origin proxy (`src/server/api-proxy/`)

The browser calls `/api/v1/...` on the web origin; the proxy forwards to `API_BASE_URL` + `/v1/...`. Details, each with a test in `proxy.test.ts` (127 cases):

- **Allowlist (19 pairs, exact):** `POST /v1/auth/sign-up/email`, `POST /v1/auth/sign-in/email`, `POST /v1/auth/sign-out`, `GET /v1/auth/get-session`, `POST /v1/auth/change-password`, `GET /v1/me`, `GET /v1/organizations`, `GET /v1/organization`, `GET /v1/members`, `PATCH` and `DELETE /v1/members/:userId`, `POST /v1/members/:userId/reset-links`, `POST` and `GET /v1/invitations`, `POST /v1/invitations/:invitationId/revoke`, `POST /v1/invitations/preview`, `POST /v1/invitations/accept`, `POST /v1/reset-links/use`, `GET /v1/audit-log`. Not forwarded: `/v1/health`, `/v1/openapi.json`, every other Better Auth endpoint, `GET /v1/auth/reset-password/:token`, any other method (HEAD, OPTIONS, PUT too).
- **Paths:** the pathname (already normalised by the URL parser: `..` and encoded dots are resolved before the proxy looks) must match a pattern exactly: only `A-Z a-z 0-9 _ - . /`, no `%`, no backslash, no empty or `.`/`..` segment, no trailing slash; `:userId` is `[A-Za-z0-9_-]{1,200}`, `:invitationId` is a lower-case UUID. The upstream path is rebuilt from the matched segments. Queries: only the keys a route takes (`limit`, `cursor` on the two lists; plus `action`, `entityType` on the audit log), each once and of the right shape, else 400.
- **Fixed upstream:** `redirect: "manual"`; an upstream 3xx (or any status outside 200 to 599) becomes a 502 in the contract shape with no `Location`; 10 second timeout (504); request body at most 64 KiB, counted while reading (a body with no length is cut at the limit: 413); answer at most 2 MiB and must be JSON (else 502).
- **Request headers sent upstream (built from nothing):** `accept`, `user-agent` (fixed), `x-request-id` (the proxy's own UUID), `content-type: application/json` (only with a body, and only if the browser's was JSON), `cookie` (as sent), `x-organization-id` (only if it looks like an id: `[A-Za-z0-9-]{1,64}`), `x-invitation-token` (sign-up only, `[A-Za-z0-9_-]{1,256}`), `origin` (set to `WEB_ORIGIN` when the browser's matched), `x-ps-proxy-secret` and `x-ps-client-ip`. Everything else is dropped: `authorization`, `x-forwarded-*`, `forwarded`, `x-real-ip`, a visitor's own `x-ps-*`, `referer`, `x-http-method-override`.
- **Response headers sent to the browser:** `content-type` (JSON), `retry-after` (digits only), `set-cookie` (below), our `x-request-id`, and the security headers (`no-store`, `no-referrer`, `nosniff`, `default-src 'none'` CSP, COOP, CORP, minimal Permissions-Policy). `set-auth-token`, `location`, CORS headers, `server`, `x-powered-by` and the rest are not forwarded.
- **Errors made by the proxy** use the contract shape (`{ error: { code, message, requestId } }`) with fixed messages: 404 `not_found`, 400 `bad_request`, 403 `origin_not_allowed`, 413 `payload_too_large`, 502 and 504 `internal`. The API's own errors pass through unchanged.

### Cookies

The API sets the Better Auth session cookie (`better-auth.session_token`, or `__Secure-better-auth.session_token` in production): `HttpOnly`, `SameSite=Lax`, `Secure` in production, no `Domain`, 7 days sliding. The browser stores it for the web origin only (host-only) and sends it back to the web origin; the proxy forwards it to the API in the `Cookie` header. The page never sees it (`HttpOnly`). On the way through, `cookies.ts` removes `Domain`, adds `HttpOnly`, forces `SameSite` to `Lax` (or keeps `Strict`; `None` is never passed on), adds `Secure` in production and for `__Secure-` and `__Host-` names, keeps `Max-Age`, `Expires` and `Path`, and drops unknown attributes and malformed lines (counted in the log, never shown). The sliding-session renewal cookie of `GET /v1/auth/get-session` and other routes passes the same way.

### CSRF

Two layers. The proxy: for `POST`, `PATCH` and `DELETE`, `Origin` must equal `WEB_ORIGIN` exactly (missing, `null`, another scheme, port or subdomain: 403 `origin_not_allowed`), and `Sec-Fetch-Site`, when the browser sends it, must be `same-origin` (`same-site`, `cross-site`, `none`: 403). For a `GET` a `cross-site` or `same-site` request is refused too; `none` (the person typed the address) and `same-origin` pass. The API: it receives the same `Origin` (the proxy forwards `WEB_ORIGIN`) and checks it against `TRUSTED_ORIGINS` for every cookie-authenticated change, as before. A non-browser client that sends no `Sec-Fetch-Site` must still send the right `Origin`. Browsers send `Origin` on every same-origin `POST`, `PATCH` and `DELETE` fetch (Fetch standard, https://fetch.spec.whatwg.org/#origin-header, not re-read in this task: unverified here, covered by the browser tests of part 3).

### Redirects

Pages never redirect to an address from the request: the only destinations are the fixed routes `/orgs`, `/sign-in`, `/invite`, `/sign-up`. The proxy never returns an upstream redirect (above). The browser client uses `redirect: "error"`, so a redirect that did get through would fail instead of being followed.

### Logging

One line per proxied request: method, route pattern (never the raw path, which may carry an id), status, duration, request id, and a short reason for a refusal. Never a header, cookie, body, query, token, password, email, visitor address or the secret (`redact.ts` scrubs by key and by content as a second line; `proxy.test.ts` sends sentinel values of each kind and scans the captured log). Network errors are logged by name only (a message can hold a host or an address).

## Per-visitor rate limits through the proxy

The API counts limits per address (`apps/api/README.md`, "Per-visitor rate limits behind the web proxy"). Behind the proxy every request would come from the web server's address, so the proxy tells the API which visitor it is:

- `x-ps-proxy-secret`: `PROXY_SHARED_SECRET`, the same value in both environments;
- `x-ps-client-ip`: the visitor's address from the configured source.

The API believes the second header only when the first matches (constant-time compare) and the address is one valid IPv4 or IPv6 address; otherwise it uses its own `req.ip`, exactly as before. The proxy never forwards a visitor's own `x-ps-*`, `x-forwarded-*`, `forwarded` or `x-real-ip`.

Where the proxy gets the address (`src/server/api-proxy/client-address.ts`):

- **`CLIENT_IP_SOURCE=socket`** (local and any host that can run `server.mjs`): the TCP peer address. A Next.js route handler cannot see the socket, and Next.js's own `x-forwarded-for` keeps a value the visitor sent (`req.headers['x-forwarded-for'] ??= remoteAddress`, `next/dist/server/base-server.js`, read 2026-12-30), so `server.mjs` (Next.js's documented custom server, https://nextjs.org/docs/app/guides/custom-server) deletes every forwarding header and the visitor's `x-ps-socket-ip`, writes the real peer address into `x-ps-socket-ip` and sets a process-wide marker. The proxy believes that header only while the marker is set; under plain `next start` or `next dev` it is ignored and **no address is sent**, so all visitors share one allowance at the API (safe, coarse; `startup-check.ts` warns in production). Checked on the built app: forged `X-Forwarded-For`, `x-ps-client-ip`, `x-ps-socket-ip` and `x-ps-proxy-secret` from a client did not reach the API, and the API saw the real peer address.
- **`CLIENT_IP_SOURCE=header:<name>`** (a hosting platform that sets one header on every request and overwrites a client's copy): that header, which must hold exactly one valid address, else none is sent. **Which platform, which header, and whether it is overwritten is UNVERIFIED until a deployment is chosen** (Phase 1 has no deploy). Never point this at `x-forwarded-for` or `x-real-ip` unless the platform's documentation says it sets that header itself and removes a visitor's copy. A platform that cannot run a custom server (`next start` only) must use this mode.

Limits that remain: counts are in memory per API process; whoever holds the secret can name any address; the secret must be set in both places (no secret in the web app: no address is sent, the API falls back to the web server's address).

## Security headers and CSP

Every page (via `src/proxy.ts`) and every proxied answer carries `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, a minimal `Permissions-Policy`, `X-Frame-Options: DENY`; pages also `X-Robots-Tag: noindex`. Static assets (`/_next/static`) get `nosniff`, `no-referrer` and `Cross-Origin-Resource-Policy` from `next.config.ts` (the proxy file does not run for them).

The page CSP (`src/server/security-headers.ts`, unit-tested) is nonce-based as the Next.js guide describes (https://nextjs.org/docs/app/guides/content-security-policy, read 2026-12-30): `default-src 'none'; script-src 'self' 'nonce-<per request>' 'strict-dynamic'; style-src 'self' 'nonce-<per request>'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'` and, when `WEB_ORIGIN` is https, `upgrade-insecure-requests`. `next dev` adds `'unsafe-eval'` and inline styles (React's debugging needs them); production never does. The nonce reaches Next.js through the request's CSP header; the root layout calls `connection()` so every page is rendered per request (a static page cannot carry a fresh nonce). Checked on the built app: the nonce is on every script and the stylesheet. There are no third-party scripts, fonts, analytics or CDN assets, and none are allowed. Our own `not-found.tsx`, `error.tsx` and `global-error.tsx` exist because Next.js's built-in versions use inline styles. Part 3 proves in a real browser that an inline script without the nonce is blocked.

## Tokens in the URL fragment

`/invite#<token>`, `/sign-up#<token>`, `/reset#<token>`. `takeFragmentToken` (`src/lib/fragment-token.ts`) reads `location.hash`, removes it from the address bar at once with `history.replaceState` (keeping Next.js's history state), and returns the token. The token is kept in memory only: React state or a ref, plus, for the invitation flow, one module variable (`pending-invitation.ts`) so it survives a client-side move from `/invite` to `/sign-in` or `/sign-up` and back; a reload loses it and the person opens the link again. It is sent only in a request body (preview, accept, reset use) or, for sign-up, the `x-invitation-token` header; never in a URL, storage, cookie, log, error text or the console. `fragment-token.test.ts` uses a window that throws on any access to `localStorage`, `sessionStorage`, `document`, `indexedDB`, `caches` or `console`, and scans the source of every token-handling file for those names. Pages that hold a token clear it when the flow ends or the page is left (`useInvitationToken`), unless they hand it to the next step on purpose (`handOff`).

The Admin's link for a person is `<origin>/invite#<token>` (part 2 builds the page that shows it once). It works for a new person (the page offers "Create an account") and an existing one (sign in, then accept).

## Pages (part 1)

| Route      | What it does                                                                                                                                                                                                                                                      | API calls                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `/`        | Session check, then `/orgs` or `/sign-in`; retry on failure                                                                                                                                                                                                       | `GET /v1/auth/get-session`                                    |
| `/sign-in` | Email and password; 401 "not right", 429 with the wait, network failure; goes to `/invite` if an invitation is waiting in memory, else `/orgs`                                                                                                                    | `POST /v1/auth/sign-in/email`                                 |
| `/sign-up` | Token from the fragment; shows organisation, role and masked email; name, email, password (rules shown); 422 "account exists" offers sign-in; success goes to `/invite`, which accepts at once                                                                    | `POST /v1/invitations/preview`, `POST /v1/auth/sign-up/email` |
| `/invite`  | Preview; signed in: Accept; not signed in: create an account or sign in (token kept in memory); a sentence for each answer: 403 email mismatch (offers sign-out), 409 already a member and used, 410 expired and revoked, 404, 429 with the wait, network failure | `preview`, `GET get-session`, `POST /v1/invitations/accept`   |
| `/reset`   | Token from the fragment; new password twice; the generic "not valid" for every unusable link (the API gives no reason); weak password keeps the link; success links to sign-in                                                                                    | `POST /v1/reset-links/use`                                    |
| `/orgs`    | PLACEHOLDER (part 2 replaces it): lists the organisations, sign-out                                                                                                                                                                                               | `GET /v1/organizations`, `POST /v1/auth/sign-out`             |

Navigation after sign-in goes only to fixed internal routes. Every page has a skip link, landmarks (`banner`, `main`, `contentinfo`), one `h1` that takes focus when the page appears, labelled fields with errors tied by `aria-describedby`, errors announced (`role="alert"`) and focused, results announced politely (`role="status"`), a polite live region for the whole app (`useAnnounce`), visible focus, 44 px targets, light and dark from the system setting, `prefers-reduced-motion`. Contrast and the 360 px layout are designed for (`globals.css`) and are checked by axe and screenshots in part 3 (not yet run).

## Tests (`pnpm --filter @partnersync/web test`, no browser, no Docker, no running API)

- `src/server/api-proxy/proxy.test.ts` (127): the allowlist both ways (21 allowed calls over 19 pairs, about 40 refused paths and methods including traversal, encoded slash and backslash, dot-dot, trailing slash, wrong case; 11 bad queries), header filtering both ways, cookie handling, CSRF (missing, wrong and cross-site Origin, every `Sec-Fetch-Site` value), redirects never followed, body limits (declared and streamed), timeout, unreachable and malformed upstream, the secret and the visitor address in each source mode, and no token, password, cookie, email, secret or address in the captured log. It runs against a real local HTTP server standing in for the API.
- `src/config.test.ts`, `src/server/startup-check.test.ts`, `src/server/security-headers.test.ts`, `cookies.test.ts`, `client-address.test.ts`, `server.test.mjs` (the custom server's stamping).
- `src/lib/fragment-token.test.ts`, `api.test.ts`, `validation.test.ts`, `messages.test.ts`.
- The per-visitor rate-limit tests of the API are in `apps/api` (`src/rate-limit.test.ts`, `src/auth/mount.test.ts`, `src/auth/auth.http.db.test.ts`).

## Not done in part 1

- Part 2: organisation picker and switcher, members, invitations, reset-link creation, audit log, the organisation-keyed in-memory store, the switch generation counter and abort of in-flight requests, `localStorage` (organisation id only) and `BroadcastChannel` for other tabs, sign-out in other tabs, the permission-aware display with `can()`.
- Part 3: Playwright browser tests (two browsers, two organisations, the full flow, reset, last-Admin error, CSP blocks injected inline script, token gone from the address bar and storage, keyboard flow, axe, screenshots at desktop and 390 px). Not part of `pnpm check`; not in CI without the owner's approval.

## Sources (read 2026-12-30)

- Next.js proxy file convention (renamed from middleware in 16): https://nextjs.org/docs/app/api-reference/file-conventions/proxy (runs on the Node.js runtime by default).
- Nonce-based CSP, dynamic rendering requirement: https://nextjs.org/docs/app/guides/content-security-policy.
- Route handlers: https://nextjs.org/docs/app/api-reference/file-conventions/route. Instrumentation: https://nextjs.org/docs/app/guides/instrumentation. Custom server: https://nextjs.org/docs/app/guides/custom-server.
- Requirements: https://nextjs.org/docs/app/getting-started/installation (Node.js 20.9 minimum; the repository runs Node 24; `next build` and `next start` were run on Node 24.24.0 here). The installed package declares `engines.node >=20.9.0`.
- ESLint for Next.js: https://nextjs.org/docs/app/api-reference/config/eslint recommends `eslint-config-next`; it was not adopted (it pulls several plugins, and `eslint-plugin-jsx-a11y` declares no support for ESLint 10). Only `eslint-plugin-react-hooks` 7.1.1 (supports ESLint 10) is used; accessibility is checked by axe in the browser tests (part 3).
