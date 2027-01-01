# Browser suite and local demo (P1-12, part 3)

Real browser tests of the real built app: Playwright drives **Brave** (a Chromium-based browser) against the **built API** and the **built web app**, over a **throwaway database**, with two made-up organisations ("Org Alpha", "Org Beta") and made-up people. Everything is local, free and throwaway. It is **not** part of `pnpm check` and **not** in CI (owner decision: CI would need a browser; ask before adding it).

## Run it

```sh
source scripts/dev-env.sh
docker compose up -d                 # Postgres must be running (the suite starts no Docker itself)
pnpm install
pnpm build                           # the suite runs apps/api/dist and the built web app; it never builds
pnpm test:e2e                        # both projects, about 1.5 minutes
pnpm test:e2e --project=desktop 06   # one project, files whose name contains 06
```

What it needs, and what it says when it is missing:

| Needs                                                                                                                | Missing                                                                                         |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Postgres on `127.0.0.1:54322` with the roles of `node tools/db-dev/setup.mjs`                                        | "Postgres is not reachable ... docker compose up -d"                                            |
| `pnpm build` done                                                                                                    | "The API or the web app is not built. Run `pnpm build` first."                                  |
| A Chromium-based browser: `E2E_BROWSER_PATH`, default `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser` | "No browser was found at the path in E2E_BROWSER_PATH ... The suite never downloads a browser." |

Optional: `E2E_SCREENSHOT_DIR` (default `~/Developer/PartnerSync-screenshots`, outside the repository).

**No browser is downloaded.** `@playwright/test` 1.66.1 and `playwright-core` 1.66.1 have no install script (npm registry, read 2026-12-30), so `pnpm install` fetches only JavaScript; browsers come from `npx playwright install`, which this suite never runs (https://playwright.dev/docs/browsers, read 2026-12-30). The suite launches the executable you name with Playwright's `executablePath` option (https://playwright.dev/docs/api/class-browsertype, read 2026-12-30). Tested with Brave 159.1.101.68 (Chromium 159) on macOS.

Output (all gitignored): `apps/web/test-results/` (failure screenshots, `servers.log` with the API's and the web servers' own log lines, which hold no secrets), `apps/web/playwright-report/` (HTML report), and the page screenshots in `E2E_SCREENSHOT_DIR`, replaced on every run.

## What starts, and what stops

`support/global-setup.ts` uses `tools/local-stack/stack.mjs`:

1. a throwaway database `e2e<4 characters>_db` with its own roles (random passwords) on the local Postgres, migrated with the repository's migrations;
2. the built API (`apps/api/dist/server.js`) on a free port: `PS_ENV=development`, `SIGNUP_MODE=invitation`, `TRUSTED_ORIGINS` = the two web origins, a random `PROXY_SHARED_SECRET` and `BETTER_AUTH_SECRET`, **normal rate limits**;
3. two built web servers (`node server.mjs`, `NODE_ENV=production PS_ENV=development`) on free ports, both `http://localhost:<port>`:
   - **main**: `CLIENT_IP_SOURCE=header:x-e2e-visitor`. Every browser context of the suite sends its own made-up address in that header, so each person has their own rate-limit allowance (the sign-in limit is 10 per 10 minutes per visitor; a whole suite from one address would hit it).
   - **socket**: `CLIENT_IP_SOURCE=socket`, the setting of a self-hosted deployment. Only `08-rate-limit` uses it.
4. Org Alpha and Org Beta with an Admin each through the API's own **bootstrap script**, then Alpha Viewer, Alpha Finance and Beta Viewer through invitation, sign-up and acceptance, and Alpha's Admin also becomes an Admin of Org Beta by invitation (so one person can switch).

At the end (also after failures) the teardown stops only these processes, by PID, and drops the database and its roles. If a run is killed hard, the next start drops any `e2e*` database whose owner process is gone (a database whose process is alive is never touched). Passwords and secrets are made up at run time and are never printed by the tests.

## What each file proves

Every test runs in two projects: `desktop` (1280x800) and `phone` (390x844, touch, 2x). Every browser context also checks, after each passing test: **no request left the web origin** (no CDN, font, analytics or other third party), **no Content-Security-Policy violation** was reported (except where the test says it expects one), and **no uncaught error** (including React hydration errors) happened.

| File                                     | Proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `00-smoke`                               | Sign-in form to the organisation picker and an organisation's overview.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `01-invitation-flow`                     | Two browsers: an Admin creates an invitation; the link is `<origin>/invite#<token>` and shown once; the Copy button puts the link on the real clipboard; the second browser opens it, the token leaves the address bar at once and is in **no** storage (local, session, cookies, IndexedDB, Cache Storage, history state, title) and **no request URL** at any step; sign-up, automatic acceptance; the person is in the member list; the Admin changes the role; removes the person; the removed person's next click shows "not a member of any organisation", their remembered organisation is dropped, and `/organization`, `/members`, `/invitations`, `/audit-log` answer 404; the used link is dead. |
| `02-reset-flow`                          | Admin creates a reset link for a member; shown once, copied, closed and gone; second browser opens `/reset#<token>`, token leaves the address bar and is in no storage or request URL; password changed; the member's other session is signed out; old password fails, new works; the link cannot be used twice (and the second try's password does not become the password).                                                                                                                                                                                                                                                                                                                               |
| `03-last-admin`                          | The only Admin removes herself or demotes herself: the specific 409 message is shown inside the dialog, nothing changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `04-no-access`                           | Viewer and Finance open Members, Invitations and Audit log by address: "You do not have permission", the API's 403, no retry button, navigation shows only the Overview. A person not in an organisation (or an unknown id): the API's 404, the picker with a notice, the remembered id dropped, none of the other organisation's names shown.                                                                                                                                                                                                                                                                                                                                                              |
| `05-organisation-switching`              | One person in both organisations. The members request of Org Alpha is **held** (the real answer fetched and kept) while she switches to Org Beta: the browser reports the Alpha request as aborted, nothing of Alpha (names, emails) is on the page before or after the held answer is let go. A second tab of the same browser follows the switch through the BroadcastChannel and clears Alpha, with the notice. Sign-out in one tab signs the other out.                                                                                                                                                                                                                                                 |
| `06-security-headers`                    | CSP with a fresh nonce, `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `nosniff`, COOP, Permissions-Policy on **every page** (11 routes, including the 404 page), on proxied answers (200, 401 and the proxy's own 404) and on a static asset. In the browser: an inline script, an inline event handler, an inline `<style>` and a `style` attribute without the nonce do **not** run or apply, and the browser reports each as a CSP violation. A link to another site sends no `Referer` and no `Origin`.                                                                                                                                                          |
| `07-csrf-and-cookies`                    | The session cookie is HttpOnly, SameSite Lax, host-only (no Domain), the only cookie, unreadable from script; `Secure` is absent only because the run is plain http on localhost. A page on **another origin** (a second tiny server) that sends the signed-in person's cookie by `fetch` (no-cors and JSON), by form post, and by GET gets nothing: 403 `origin_not_allowed` or a browser refusal, and the invitation list does not change. Direct requests with the cookie and a wrong, missing, `null` or cross-site declared origin are all 403; the right origin works.                                                                                                                                |
| `08-rate-limit`                          | (desktop only, once per run) In the socket-mode server, ten wrong-password attempts from the browser answer 401, the eleventh 429 with "Try again in N seconds" shown; requests to the web port with forged `X-Forwarded-For`, `X-Real-IP`, `Forwarded`, `x-ps-client-ip`, a wrong `x-ps-proxy-secret`, `x-ps-socket-ip` and the suite's own header are all still 429; a different visitor of the same API is not limited.                                                                                                                                                                                                                                                                                  |
| `09-keyboard`                            | Keyboard only: heading takes focus, skip link visible on focus and moves focus to the content, tab order of the sign-in form and of the members page (switcher, navigation, sign-out, content), Space and Enter, errors take focus and are tied to their field (`aria-invalid`, `aria-describedby`), a dialog opened by Enter starts on Cancel, Tab never leaves it, Escape closes it and focus returns to the opener, switcher by type-ahead and the explicit button.                                                                                                                                                                                                                                      |
| `10-pages-screenshots-accessibility`     | For each of 15 pages and states (sign in, sign up from an invitation, invitation signed out, accept invitation, reset, picker, switcher focused, overview, members, confirmation dialog, invitations with the link shown once, audit log, no permission, error state, page not found): an **axe-core** scan in the light **and** the dark scheme that fails on serious or critical violations, a screenshot of each, no horizontal scroll, and on the phone: targets of at least 44 px for buttons, fields and navigation links, at 390 and at 360 px.                                                                                                                                                      |
| `11-invitation-revoke-and-copy-fallback` | When the browser refuses the clipboard the page selects the whole link and says how to copy it; an Admin revokes an invitation after a confirmation, its link stops working, and the audit log shows both events.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Screenshots (`NN-page__desktop-1280|phone-390__light|dark.png`): 01 sign-in, 02 sign-up from invitation, 03 invitation (signed out), 04 accept invitation, 05 reset password, 06 organisation picker, 07 switcher (focused), 08 overview, 09 members, 10 confirmation dialog, 11 invitations with the copy-once panel, 12 audit log, 13 no-permission, 14 error state, 15 page not found, 16 last-Admin error (light only), 17 picker after removal (light only). Light and dark for 01 to 15.

## What the suite does NOT prove

- Only Brave/Chromium. No Firefox, no Safari/WebKit, no real phone (the phone project is a 390x844 touch viewport in the same engine; real iOS Safari behaviour, the on-screen keyboard and safe areas are untested).
- No screen reader was used. axe-core finds about a third of accessibility problems; the keyboard tests and the markup are the rest. Contrast is axe's calculation in both schemes.
- `PS_ENV=development` on plain http: the production-only behaviour (`Secure` and `__Secure-` cookie, `upgrade-insecure-requests`, https-only origins, the start-up refusals) is covered by unit tests and by the earlier build checks, not by this browser run.
- The held request of `05` proves the page aborts and draws nothing of the old organisation; a late answer that a fetch **ignores the abort** for is covered by the unit tests of the store (a browser cannot deliver an answer to an aborted `fetch`).
- Inline script that a **running script creates** is blocked (that is why `'strict-dynamic'` was removed from the CSP, see apps/web/README.md); the suite does not try injection through a vulnerable page, because the app has no known injection point.
- Hosted behaviour (Supabase, a deployed host, the platform's real client-address header: `CLIENT_IP_SOURCE=header:<name>` is UNVERIFIED until a platform is chosen) is not tested.
- Several people at once, slow networks, very long lists ("Load more" is not clicked), the empty audit log, the registration of an existing email, and the 5-minute timeout that clears a shown link.

## Try it yourself on your Mac with two made-up organisations

Everything below is local and made up. Nothing leaves your Mac. You need `docker compose up -d` already running (Postgres) and `pnpm build` done.

### The short way: one command

```sh
cd ~/Developer/PartnerSync            # your copy of the repository
source scripts/dev-env.sh
pnpm build
pnpm demo:web
```

After about ten seconds it prints a web address (`http://localhost:<port>/sign-in`) and, for each of the two organisations, the Admin's name, email and password (made up by this run and shown only in your terminal). **Ctrl+C** stops the servers and deletes the throwaway database.

Then, with two windows (a normal one and a private one, so the two people do not share cookies):

1. **Window 1**: open the printed address and sign in as Alice (Org Alpha's Admin). You should land on "Your organisations" with **Org Alpha**; click **Open**. The overview shows "Organisation: Org Alpha (Admin)" and links to Members, Invitations and Audit log.
2. **Invitations** > email `guest@example.test`, role Viewer > **Create invitation**. A box says "This link is shown only once". Click **Copy link** (you see "Link copied to the clipboard."). The link looks like `http://localhost:<port>/invite#...`; the secret is after the `#`.
3. **Window 2** (private): paste the link. Watch the address bar: the part after `#` disappears at once. Click **Create an account**, use name `Guest Person`, email `guest@example.test`, a password of your own (at least 12 characters, made up). You should see "You joined Org Alpha as Viewer.", then **Continue** and **Open** Org Alpha: the Overview offers no Members page (a Viewer cannot use it). Type `/members` after the address: "You do not have permission to see this page."
4. **Window 1**: **Members** now lists Guest Person as Viewer. Choose a new role (Finance) > **Change role** > confirm. Window 2: reload: the role shown is Finance.
5. **Window 1**: Members > Alice's own card > **Remove** > "Remove from organisation": the dialog stays open and says "This would leave the organisation without an Admin." (you are the only Admin). Cancel.
6. **Window 1**: Members > Guest Person > **Create reset link** > **Create link**: a one-time link `.../reset#...`. In Window 2 sign out, open that link, choose a new password twice > **Change password**. Sign in with the old password: "The email or password is not right." With the new one it works. Open the reset link again: "This reset link is not valid."
7. **Switching**: in a third place (or Window 1 after signing out) sign in as Ben (Org Beta's Admin). Create an invitation for **Alice's email** with role Admin, open the link in Window 1 (signed in as Alice) and accept. Alice now has a "Switch to" list with both organisations. Open **Members** in Org Alpha, choose Org Beta in the list and press **Switch organisation**: nothing of Org Alpha stays on the page. Open a second tab of the same window first, and it follows the switch with a notice.
8. **Window 1**: remove Guest Person (Members > Remove). In Window 2 click **All organisations**: "You are not a member of any organisation yet."
9. **Audit log** (Admin) lists every one of these changes, newest first.
10. Stop: **Ctrl+C** in the terminal. It prints "Stopped. The throwaway database is gone."

### By hand (API and web in two terminals)

**Terminal 1** (database, bootstrap, API). The two `export` lines that hold passwords use made-up values; change them if you like (12 characters or more).

```sh
cd ~/Developer/PartnerSync
source scripts/dev-env.sh
pnpm build
eval "$(node tools/local-stack/database.mjs create)"     # a throwaway database; exports DATABASE_URL, AUTH_DATABASE_URL, BOOTSTRAP_DATABASE_URL, BETTER_AUTH_SECRET, PS_THROWAWAY_DATABASE
export PS_ENV=development PORT=4000 BASE_URL=http://localhost:4000
export TRUSTED_ORIGINS=http://localhost:3000 SIGNUP_MODE=invitation
export PROXY_SHARED_SECRET='local-throwaway-proxy-secret-0123456789abcdef'

export BOOTSTRAP_ORG_NAME='Org Alpha' BOOTSTRAP_ADMIN_NAME='Alice Alpha' BOOTSTRAP_ADMIN_EMAIL='alice.alpha@example.test' BOOTSTRAP_ADMIN_PASSWORD='alpha-made-up-password-1'
pnpm --filter @partnersync/api bootstrap                 # prints organization_id= and user_id= (nothing else)
export BOOTSTRAP_ORG_NAME='Org Beta' BOOTSTRAP_ADMIN_NAME='Ben Beta' BOOTSTRAP_ADMIN_EMAIL='ben.beta@example.test' BOOTSTRAP_ADMIN_PASSWORD='beta-made-up-password-1'
pnpm --filter @partnersync/api bootstrap
unset BOOTSTRAP_ADMIN_PASSWORD BOOTSTRAP_DATABASE_URL

pnpm --filter @partnersync/api start                     # keeps running; Ctrl+C stops it
```

**Terminal 2** (web):

```sh
cd ~/Developer/PartnerSync
source scripts/dev-env.sh
export PS_ENV=development API_BASE_URL=http://localhost:4000 WEB_ORIGIN=http://localhost:3000 CLIENT_IP_SOURCE=socket WEB_PORT=3000
export PROXY_SHARED_SECRET='local-throwaway-proxy-secret-0123456789abcdef'
pnpm --filter @partnersync/web start                     # keeps running; Ctrl+C stops it
```

Open `http://localhost:3000/sign-in` and follow the steps above with `alice.alpha@example.test` / `alpha-made-up-password-1` and `ben.beta@example.test` / `beta-made-up-password-1`. The ports 4000 and 3000 must be free; the web address must be exactly `http://localhost:3000` (it is the one the API trusts).

**Stop and clean up**: Ctrl+C in terminal 2, then in terminal 1; then, in terminal 1 (it still has `PS_THROWAWAY_DATABASE`):

```sh
node tools/local-stack/database.mjs drop "$PS_THROWAWAY_DATABASE"
```

That deletes the throwaway database and its roles. The main `partnersync` development database is never touched. The commands above were run once end to end on 2026-12-30 (bootstrap of both organisations, API and web started, sign-in page and an Admin sign-in answered 200, stopped, database dropped).
