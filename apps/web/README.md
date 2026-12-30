# @partnersync/web

The web app (Next.js 16.5.3 App Router, React 19.3.1, TypeScript strict). **No business logic and no database access here** (CLAUDE.md): every decision is the API's (`apps/api`). The pages show what the API answers and display its refusals. Hiding a button is a courtesy; the API is the authority. ESLint fails the build if `apps/web` imports `pg`, `@partnersync/db` or `@partnersync/api` (`eslint.config.js`, tested in `tools/lint-rules.test.mjs`). It may import `@partnersync/contracts` (schemas and types) and, for part 2, `can()` from `@partnersync/domain` to decide what to SHOW.

P1-12 is built in three parts. This file describes part 1 (scaffold, proxy, security, auth pages), part 2 (the organisation pages, the switcher and the in-memory store; see "Part 2" below) and part 3 (the browser suite and the local demo; see "Part 3" below and `e2e/README.md`).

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
  src/app/(app)/           signed-in pages (part 2): layout.tsx, orgs, overview, members, invitations, audit-log (thin server wrappers that set the title)
  src/views/               the client views of those pages (part 2)
  src/app/page.tsx          home: session check, then /overview (last organisation known in this browser), /orgs or /sign-in
  src/components/           ui.tsx (PageHeading, Notice, Field, SubmitButton), live-region.tsx, sign-out-button.tsx,
                            app-shell.tsx, confirm-dialog.tsx, copy-once-panel.tsx, states.tsx (part 2)
  src/lib/                  api.ts (typed client), fragment-token.ts, pending-invitation.ts, use-*.ts hooks,
                            messages.ts, invite-messages.ts, validation.ts, labels.ts; part 2: org-store.ts, org-browser.ts,
                            org-api.ts, org-data.ts, use-org.ts, permissions-ui.ts, failure-messages.ts, audit-display.ts,
                            links.ts, clipboard.ts, shown-link.ts
  src/test-support/         fake upstream (a real local HTTP server) for the proxy tests
  e2e/                      the browser suite (Playwright, local only, part 3): README.md, playwright.config.ts, support/, tests/
```

Shared with the root: `tools/local-stack/` (`stack.mjs` starts a throwaway database, the built API and web servers; `demo.mjs` is `pnpm demo:web`; `database.mjs` is for a by-hand run).

Part 2 builds on: `src/lib/api.ts` (pass `orgId` explicitly: that is the ONLY thing that sets `X-Organization-Id`; the pages never do, the store does), `components/ui.tsx`, `components/live-region.tsx` (`useAnnounce()`), `components/sign-out-button.tsx` (`onSignedOut` is the hook for the cross-tab broadcast). Part 3 starts `apps/api` (built) and `node server.mjs` against a throwaway database; the production and `PS_ENV=development` combination above is how to run the built app on `http://localhost`.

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

Two layers. The proxy: for `POST`, `PATCH` and `DELETE`, `Origin` must equal `WEB_ORIGIN` exactly (missing, `null`, another scheme, port or subdomain: 403 `origin_not_allowed`), and `Sec-Fetch-Site`, when the browser sends it, must be `same-origin` (`same-site`, `cross-site`, `none`: 403). For a `GET` a `cross-site` or `same-site` request is refused too; `none` (the person typed the address) and `same-origin` pass. The API: it receives the same `Origin` (the proxy forwards `WEB_ORIGIN`) and checks it against `TRUSTED_ORIGINS` for every cookie-authenticated change, as before. A non-browser client that sends no `Sec-Fetch-Site` must still send the right `Origin`. Browsers send `Origin` on every same-origin `POST`, `PATCH` and `DELETE` fetch (Fetch standard, https://fetch.spec.whatwg.org/#origin-header, not re-read in this task: unverified against the standard, but checked in Brave: every `POST`, `PATCH` and `DELETE` the pages make in `e2e/tests/01`, `02`, `03` and `11` passes the proxy's exact-`Origin` check, and `07-csrf-and-cookies` shows the refusals).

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

The page CSP (`src/server/security-headers.ts`, unit-tested) is nonce-based as the Next.js guide describes (https://nextjs.org/docs/app/guides/content-security-policy, read 2026-12-30): `default-src 'none'; script-src 'self' 'nonce-<per request>'; style-src 'self' 'nonce-<per request>'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'` and, when `WEB_ORIGIN` is https, `upgrade-insecure-requests`. `next dev` adds `'unsafe-eval'` and inline styles (React's debugging needs them); production never does. The nonce reaches Next.js through the request's CSP header; the root layout calls `connection()` so every page is rendered per request (a static page cannot carry a fresh nonce). Checked on the built app: the nonce is on every script and the stylesheet. There are no third-party scripts, fonts, analytics or CDN assets, and none are allowed. Our own `not-found.tsx`, `error.tsx` and `global-error.tsx` exist because Next.js's built-in versions use inline styles. **`'strict-dynamic'` is not used** (part 3 finding, 2026-12-30, Brave 159 / Chromium): with it, a `<script>` element that a running script creates and fills with inline text ran without a nonce, because `'strict-dynamic'` trusts scripts that trusted scripts create; without it the same inline script is blocked and reported, and this origin's own chunk files load through `'self'`. The browser suite (`e2e/tests/06-security-headers.spec.ts`) proves that an inline script, an inline event handler, an inline `<style>` and a `style` attribute without the nonce do not run or apply, and that the browser reports each as a CSP violation.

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
| `/orgs`    | Part 2: see "Part 2" below                                                                                                                                                                                                                                        |                                                               |

Navigation after sign-in goes only to fixed internal routes. Every page has a skip link, landmarks (`banner`, `main`, `contentinfo`), one `h1` that takes focus when the page appears, labelled fields with errors tied by `aria-describedby`, errors announced (`role="alert"`) and focused, results announced politely (`role="status"`), a polite live region for the whole app (`useAnnounce`), visible focus, 44 px targets, light and dark from the system setting, `prefers-reduced-motion`. Contrast and the 360 px layout are designed for (`globals.css`) and are checked by axe and screenshots in the browser suite (part 3, `e2e/`).

## Tests (`pnpm --filter @partnersync/web test`, no browser, no Docker, no running API)

- `src/server/api-proxy/proxy.test.ts` (127): the allowlist both ways (21 allowed calls over 19 pairs, about 40 refused paths and methods including traversal, encoded slash and backslash, dot-dot, trailing slash, wrong case; 11 bad queries), header filtering both ways, cookie handling, CSRF (missing, wrong and cross-site Origin, every `Sec-Fetch-Site` value), redirects never followed, body limits (declared and streamed), timeout, unreachable and malformed upstream, the secret and the visitor address in each source mode, and no token, password, cookie, email, secret or address in the captured log. It runs against a real local HTTP server standing in for the API.
- `src/config.test.ts`, `src/server/startup-check.test.ts`, `src/server/security-headers.test.ts`, `cookies.test.ts`, `client-address.test.ts`, `server.test.mjs` (the custom server's stamping).
- `src/lib/fragment-token.test.ts`, `api.test.ts`, `validation.test.ts`, `messages.test.ts`.
- Part 2 (all in `src/lib`, no browser): `org-store.test.ts` (32: the generation, abort, a slow answer of organisation A dropped after the switch to B with fake timers and with a fetch that ignores the abort, wiped data, scopes, 401, two tabs, storage that does not work, start and stop), `org-browser.test.ts` (11: localStorage, BroadcastChannel, the `storage` fallback, throwing storage), `permissions-ui.test.ts` (34, parses `docs/permission-matrix.md`), `failure-messages.test.ts` (18, every status the pages handle), `audit-display.test.ts` (12, unexpected keys and values never shown), `links.test.ts` (6), `clipboard.test.ts` (6), `shown-link.test.ts` (4), `labels.test.ts` (4); and `fragment-token.test.ts` now also fails if any file that builds, holds, shows or copies a link, or any page of the signed-in area, touches storage, cookies, the console or `BroadcastChannel`, and if any browser code outside `lib/org-browser.ts` does.
- The per-visitor rate-limit tests of the API are in `apps/api` (`src/rate-limit.test.ts`, `src/auth/mount.test.ts`, `src/auth/auth.http.db.test.ts`).

## Part 2: the organisation pages (P1-12)

### Routes (one flat structure under the route group `(app)`; the organisation is the store's selection, not part of the URL)

| Route          | What it does                                                                                                                                                                | API calls (all through the proxy; organisation calls carry `X-Organization-Id`)                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/` (home)     | Signed in: `/overview` when an organisation was last used in this browser, else `/orgs`; signed out: `/sign-in`                                                             | `GET /v1/auth/get-session`                                                                                        |
| `/orgs`        | The picker. Lists the person's organisations, `Open` selects one (clears everything of the previous one). Empty state explains how to join. Shows the "not a member" notice | `GET /v1/organizations`                                                                                           |
| `/overview`    | Organisation name, the person's role, links to the pages the role may use                                                                                                   | `GET /v1/organization`                                                                                            |
| `/members`     | List; Admins change a role, remove a person (confirmation dialogs), create a reset link (shown once)                                                                        | `GET /v1/members`, `GET /v1/me`, `PATCH` and `DELETE /v1/members/:userId`, `POST /v1/members/:userId/reset-links` |
| `/invitations` | List with status, "Load more"; Admins create (link shown once) and revoke (confirmation)                                                                                    | `GET /v1/invitations` (`cursor`), `POST /v1/invitations`, `POST /v1/invitations/:id/revoke`                       |
| `/audit-log`   | Admin: newest first, "Load more", filters for action and type of record; only allowlisted keys of before/after are shown                                                    | `GET /v1/audit-log` (`cursor`, `action`, `entityType`)                                                            |

Every signed-in page also calls `GET /v1/organizations` (switcher) and, when an organisation is selected, `GET /v1/organization` (role for the navigation, a courtesy). Sign-out is in the frame of every page (`POST /v1/auth/sign-out`).

All states are written in plain language and exist on every page: loading, empty, failure with "Try again", no permission (403: explained, no retry), organisation not found or not a member (404: the selection is dropped and the picker is shown with a notice), rate limited (429: "Try again in N seconds" from `Retry-After`), network failure. A 401 anywhere ends the session and goes to `/sign-in`. The last-Admin 409 (`last_admin`) and the reset refusal (409 `reset_not_allowed`, one fixed sentence that does not guess why) have their own messages (`src/lib/failure-messages.ts`, tested for every status).

### The store and switching (`src/lib/org-store.ts`, pure TypeScript, no React)

- One in-memory store per tab holds the organisation data (`organization`, `members`, `invitations`, `audit`, `link`) for the SELECTED organisation only, and the person's own data (`organizations`, `me`) separately.
- **Switch generation.** A counter that rises whenever the organisation changes (here or in another tab), the selection is dropped, or the session ends. Every request goes through `store.request()`: it takes the current organisation, builds the API calls bound to it (`src/lib/org-api.ts`: a page never passes an organisation id, so `X-Organization-Id` is always the current one), owns an `AbortController`, and remembers the generation. When the answer arrives: a different generation (or an aborted signal) means `{ stale: true }`: nothing is rendered or stored, even if the fetch ignored the abort. `setOrgData` checks the generation again. A newer request with the same `scope` aborts the older one (a filter change, "Load more").
- **Switching** (`select`): abort every organisation request in flight, delete all organisation data (members, invitations, audit entries, a link just created), raise the generation, store the id, tell the other tabs. The page area of the frame is keyed by the generation, so the whole page remounts: no component state, form text, dialog or list of the previous organisation survives.
- **Storage:** the selected organisation id (a UUID) in `localStorage` under `partnersync.selected-org`, in ONE module (`src/lib/org-browser.ts`; a test fails if any other browser code touches storage, cookies, IndexedDB, the console or `BroadcastChannel`). Nothing else is stored, ever. A browser that blocks storage still works in one tab (the state says `persistent: false`).
- **Other tabs:** `BroadcastChannel("partnersync")` carries `{type:"org-selected", orgId}` and `{type:"signed-out"}`; the fallback is the `storage` event (a short message with a counter). Every message is validated (`parseCrossTabMessage`). A tab that gets another organisation clears its data at once, follows, and shows "The organisation was changed in another tab. You are now viewing ...". A sign-out in one tab ends the session in all (they clear everything and go to `/sign-in`). A tab that was hidden also compares with storage when it becomes visible again.
- **Links shown once** (`link` key): built as `<WEB_ORIGIN>/invite#<token>` or `/reset#<token>` (`src/lib/links.ts`: fragment, never a query; the origin is `WEB_ORIGIN`, handed from the server layout), held in the store only, shown in a labelled region with a copy button (Clipboard API; fallback selects the text and announces how to copy), dropped on close, on leaving the page, on switching organisation, on sign-out and after five minutes.
- **Permissions:** `visiblePages` and the button helpers (`src/lib/permissions-ui.ts`) use `can()` of `@partnersync/domain` to decide what to SHOW; `permissions-ui.test.ts` compares them with the table in `docs/permission-matrix.md`. The API decides every request.

### Accessibility and layout

Skip link kept; the switcher is a region labelled "Organisation switcher" (a native select and an explicit "Switch organisation" button, so arrowing through the options never switches by accident); the navigation is `nav` "Pages of this organisation" with `aria-current="page"`; the page heading takes focus on every route change and organisation switch; titles are set per page. Dialogs are the native `<dialog>` opened with `showModal()` (focus trap, Escape, labelled, `aria-modal`, focus starts on "Cancel" and returns to the opener or the page heading). Lists are stacked records (no table): no horizontal scroll at 360 px, 44 px targets, visible focus, light and dark, reduced motion. Run with axe-core in Brave, light and dark, desktop and phone (part 3, `e2e/`); not run with a screen reader.

## Part 3: the browser suite and the local demo

`pnpm test:e2e` runs Playwright against the built API and web app in Brave (a Chromium browser; no browser is downloaded, `E2E_BROWSER_PATH` names the executable), over a throwaway database, with two made-up organisations: 72 browser tests in a desktop (1280x800) and a phone (390x844) project, 71 run (the rate-limit test runs once). It covers the full invitation flow with two browsers, the reset-link flow, the last-Admin error, no-permission and not-a-member states, organisation switching with a held in-flight request, a second tab and sign-out in one tab, security headers on every page, CSP blocking in the browser, cross-origin CSRF attempts with a real cookie, the per-visitor sign-in limit through the proxy, keyboard-only use, axe scans of every page in both colour schemes, and the phone layout rules. It also saves a screenshot of every page. It is local only: not in `pnpm check`, not in CI. **How to run it, what it needs, what each test proves, what it does not prove, and a step-by-step "try it yourself" guide with `pnpm demo:web`: `e2e/README.md`.**

Bugs the browser suite found, and the fixes (2026-12-30):

- A script element that a running script created and filled with inline text ran without a nonce, because the CSP used `'strict-dynamic'`. The CSP no longer uses it (see "Security headers and CSP").
- After a person was removed from an organisation, the picker (`/orgs`) still listed it as "current" until the next reload, because the frame loads the list once. The picker now asks again when it opens and drops the remembered organisation when it is no longer in the list.

Accessibility, found by axe-core: no serious or critical violation on any of the 15 pages and states, light or dark, desktop or phone. Minor or moderate findings (if any) are listed per test as annotations in the HTML report (`apps/web/playwright-report`).

## Not done

- Anything in `e2e/README.md`, "What the suite does NOT prove": other browsers, a real phone, a screen reader, production-mode cookies and https in a browser, a hosted deployment, the platform's client-address header.
- The browser suite in CI (needs the owner's decision: it needs a browser on the runner).

## Sources (read 2026-12-30)

- Next.js proxy file convention (renamed from middleware in 16): https://nextjs.org/docs/app/api-reference/file-conventions/proxy (runs on the Node.js runtime by default).
- Nonce-based CSP, dynamic rendering requirement: https://nextjs.org/docs/app/guides/content-security-policy.
- Route handlers: https://nextjs.org/docs/app/api-reference/file-conventions/route. Instrumentation: https://nextjs.org/docs/app/guides/instrumentation. Custom server: https://nextjs.org/docs/app/guides/custom-server.
- Requirements: https://nextjs.org/docs/app/getting-started/installation (Node.js 20.9 minimum; the repository runs Node 24; `next build` and `next start` were run on Node 24.24.0 here). The installed package declares `engines.node >=20.9.0`.
- ESLint for Next.js: https://nextjs.org/docs/app/api-reference/config/eslint recommends `eslint-config-next`; it was not adopted (it pulls several plugins, and `eslint-plugin-jsx-a11y` declares no support for ESLint 10). Only `eslint-plugin-react-hooks` 7.1.1 (supports ESLint 10) is used; accessibility is checked by axe in the browser tests (part 3).
