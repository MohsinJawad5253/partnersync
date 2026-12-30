# P1-01 findings: Better Auth under a non-owner role, through PgBouncer

Date: 2026-12-30. Throwaway spike; the code is in this folder, the numbers below come from running it. Sources are the installed library code under `node_modules` (paths relative to `better-auth/dist` unless stated) and the official docs, read 2026-12-30.

## Status of the six acceptance items

The spike could not complete item 6, and therefore not the PgBouncer part of the others, because the PgBouncer container could not reach Postgres. This is an environment problem, not a Better Auth result.

- `node run.mjs` (the real run, through PgBouncer) stops before any item is tried and exits with code 2:
  `PgBouncer on 127.0.0.1:6432 answers but cannot serve a connection: server login has been failing, cached error: server DNS lookup failed (server_login_retry)`.
  I retried at the start and again after each stage of the work, with the same result every time. The container `ps-spike-pgbouncer` is listening, but PgBouncer cannot resolve `host.docker.internal`, the host in its `DATABASE_URL`. I was told not to run docker commands, so I could not inspect or restart it.
- To test everything else I added `SPIKE_DIRECT=1` (development switch, pooled connections go straight to Postgres on 54322). In that mode, run several times in a row from a clean state:
  items 1 to 4 PASS, item 5 PASS on the grants and role checks (but not through PgBouncer), item 6 FAIL by design (the run prints that it was not through PgBouncer, 12 client connections used 12 backend connections).
  Everything in section "Findings" below was measured in this direct mode. Where a result could depend on the pooler it is marked.
- Not yet proven because the pooler is unreachable: the multiplexing check (12 clients, at most 5 backends), the control that a named prepared statement fails through this PgBouncer, and every item through port 6432. The code for these is written and runs up to that point, but the pooled branch has not executed once. Treat item 6 as untested, not as passed or failed.

Suggested fix for the owner (unverified, needs docker): recreate the container with a reachable host, for example `--add-host host.docker.internal:host-gateway`, or put the container on the Compose network and use the Postgres service name or its IP in `DATABASE_URL`. Then run `node run.mjs` twice.

## Findings (a to h)

### a. Are session and reset tokens stored in plain text? Can they be hashed?

- Session token: yes, plain. `ps_auth.session.token` equals the raw token (`generateId(32)`, `db/internal-adapter.mjs:347`). The bearer token returned in `set-auth-token` is `token + "." + HMAC signature` (`plugins/bearer/index.mjs`). I found no option that hashes the session token (searched the options type `init-options.d.mts` and the adapters).
- A leaked database row can be used as a bearer token with the default config: the bearer plugin signs an unsigned token itself (`bearer/index.mjs`, branch without "."). Tested: the raw DB value returned 200 on `/me`.
  Fix, tested: `bearer({ requireSignature: true })`. The raw DB value then returns 401 and the signed `set-auth-token` value still returns 200 (docs: https://www.better-auth.com/docs/plugins/bearer, "requireSignature, default false").
- Reset token: plain by default. The row is `verification.identifier = "reset-password:<token>"`, `value = <user id>`. The token is `generateId(24)`, 24 base62 characters, about 143 bits (`api/routes/password.mjs:74`). Observed length 24.
- Hashing exists for verification rows: `verification: { storeIdentifier: "hashed" }` (docs: https://www.better-auth.com/docs/reference/options#verification). Tested: the token is then absent from the database, the identifier is `base64url(sha256("reset-password:" + token))`, and `resetPassword` with the token still works (`db/verification-token-storage.mjs`).
- Consequence for ADR 0004: with `storeIdentifier: "hashed"` there is no encrypted copy of the reset link to keep. The token can only be shown from memory in the same request (see e). The session token column stays plain, so the database is sensitive; `requireSignature: true` removes the replay risk of a database read but not the secret key risk.

### b. Is revocation immediate?

Yes in this configuration. With a database and no `secondaryStorage`, `session.cookieCache` is not enabled (`context/create-context.mjs:49` only forces the cookie cache on when there is no server session store). Observed: `cookieCache` unset, the only cookie set on sign-in is `better-auth.session_token`.
Revoked bearer token on the very next request: 401 after `POST /api/auth/sign-out`. A session row deleted directly in SQL (no Better Auth involved): 200 before, 401 on the next request. Also, after `resetPassword` with `revokeSessionsOnPasswordReset: true`, a session open before the reset got 401.
Do not turn `session.cookieCache` on.

### c. Can the public reset route be disabled while the server-side call works?

Yes. `disabledPaths: ["/request-password-reset", "/reset-password"]` makes both HTTP routes return 404, while `auth.api.requestPasswordReset` and `auth.api.resetPassword` still work and still call `sendResetPassword` (tested on the same instance).
Details: the check is an exact string match in the HTTP router only (`api/index.mjs`, `onRequest`: `disabledPaths.includes(normalizedPath)`). Direct `auth.api.*` calls never pass through it.
Without it (default), a public `POST /api/auth/request-password-reset` with a known email answered 200 and ran our callback, so a usable token was created for anyone who knows an email. It is only harmless when the callback does not deliver the token anywhere.
Limit: `GET /api/auth/reset-password/:token?callbackURL=...` contains the token in the path, so it cannot be listed. It still answered 302 on the locked instance. It only redirects after checking the token exists, but it is a validity check for anyone holding a token. Consider also guarding it in a proxy or ignoring it, since our reset page will call our own endpoint.

### d. Can sign-up be gated by an invitation?

Yes, tested. Mechanism: `databaseHooks.user.create.before(user, context)` reads the header `x-invitation-token` from `context.request.headers` (HTTP request) or `context.headers` (a server-side `auth.api` call that passes `headers`) and returns `false` unless the token is valid. Results on the HTTP route:

- no header: 400 `FAILED_TO_CREATE_USER`, no user row;
- wrong token: 400, no user row (0 rows after both refusals);
- valid token: 200, user created.
- server-side `auth.api.signUpEmail` without headers: refused the same way.

The hook runs for every path that creates a user, so it covers the HTTP route and server-side calls. The token reaches the hook only through the headers of the request, not the body (the body schema is fixed). Limits (inferred from the hook signature, not tested): the hook can validate but cannot consume the invitation atomically with user creation, because it runs inside Better Auth's own transaction, not ours. Consuming it (single use) needs our own code, either in the same hook with a conditional update, or by doing sign-up through our own endpoint. A `hooks.before` middleware on `/sign-up/email` is the other documented option; I did not test it because the database hook already covers all paths.

### e. Can `sendResetPassword` return the token within the same request?

Yes. The callback is awaited: `api/routes/password.mjs` calls `ctx.context.runInBackgroundOrAwait(sendResetPassword(...))`, which awaits unless `advanced.backgroundTasks.handler` is set (it is not). Tested with a callback that sleeps 150 ms: after `await auth.api.requestPasswordReset(...)` the token was already captured, the call took 155 ms.
Tested with our own endpoint `POST /admin/reset-link`: it runs `auth.api.requestPasswordReset` inside an `AsyncLocalStorage` scope; the callback writes the token to that scope; the endpoint returns it in its own response. 4 concurrent requests gave 4 distinct tokens and each token reset the right user (4 of 4). So "return the link once in the response and store only metadata" (P1-09) is possible, and with `storeIdentifier: "hashed"` nothing recoverable stays in the database.
Condition: never configure `backgroundTasks.handler`, or the callback runs after the response and the token would not be in the response.

### f. Which queries does Better Auth run?

Counted from the statement texts of the Better Auth pools (parameter values are never recorded):

- `select ... from ps_auth."user" ...` style reads, `insert into`, `update`, `delete from`, plus `begin`, `commit`, `rollback`.
- Transactions: only when `database.transaction: true` is set. In the object form `{ dialect, type, schemaName }` the default is off (`@better-auth/kysely-adapter` `createKyselyAdapter`: `transaction: db.transaction`, undefined). Observed with it on: `begin` 12, `commit` 11, `rollback` 1 on the main instance over the flows (the rollback is the refused duplicate sign-up or a refused reset, not tested which). Observed with it off: zero `begin`. A plain `new Pool()` passed as `database` gets transactions on, but then `schemaName` is not available. So set `transaction: true` explicitly.
- Named prepared statements: none (0 out of 233). `pg` only uses the unnamed extended protocol for parameterised queries, which PgBouncer supports in transaction mode. This is the part the unreachable PgBouncer was meant to confirm end to end.
- No `SET`, `set_config`, advisory locks, `LISTEN`/`NOTIFY` or savepoints appear.
- First use of each instance runs two read-only catalog queries as the Better Auth role: `SELECT pg_catalog.current_schemas(true)::text[]` and one `pg_namespace`/`pg_class`/`pg_attribute` introspection (`ns.nspname` ...). This is the runtime schema validation (`context/create-context.mjs:232`, `api/index.mjs` `onRequest`). It needed no extra grant and no CREATE right, so nothing had to be disabled. (`advanced.database.validateSchema: false` would turn it off; not needed.)
- Better Auth logged 6 lines at debug level in the whole run, none with a token. Warn lines: "Invalid password" for the two wrong-password sign-ins.
- Pool sizing note (not tested through PgBouncer): a transaction holds one server connection for its duration. Keep the Better Auth pool `max` at or below PgBouncer's pool size and below its `max_client_conn` so queued work cannot starve a transaction.

### g. Versions, licence, Node

better-auth 1.7.32, licence MIT, `engines` not declared; pg 8.23.1; express 5.3.0; kysely 0.29.10 (needed to build the dialect for `schemaName`, pinned as a direct dependency); CLI package `auth` 1.7.32 (MIT, Node >= 22.12). Run on Node v24.24.0, Postgres 17.12. All pinned exactly in `package.json` and `pnpm-lock.yaml`. Better Auth telemetry is disabled in the config (`telemetry: { enabled: false }`, and `BETTER_AUTH_TELEMETRY=0` for the CLI).

### h. The generate command

Works: `pnpm exec auth generate --config auth.config.mjs --output sql/001_better_auth.generated.sql -y` with CLI package `auth` 1.7.32 (the docs say `npx auth@latest generate`). The `@better-auth/cli` package is at 1.4.21, is marked deprecated ("Package no longer supported") and depends on `better-auth` 1.4.21, so it does not fit 1.7.32. The CLI connects to the database to compare, so it needs read access to an empty database and a reachable Postgres; it prints, never runs, the SQL. With `schemaName` it starts the file with `create schema if not exists "ps_auth";` and qualifies every table name, as the docs say (https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema). The generated tables are `user`, `session`, `account`, `verification`, with camelCase quoted column names and a unique `email`.

## Other observations

- The first-use schema check, the dialect form of `database`, and `transaction` are the three things the docs did not make obvious. The docs (https://www.better-auth.com/docs/adapters/postgresql) show `schemaName` only inside the Kysely dialect form, not with a bare `Pool`; the task text's "pg Pool with schemaName" is that form (`new PostgresDialect({ pool })`).
- Email case: sign-in with `User1@Example.TEST` for an account created as `user1@example.test` succeeded (200). Whether sign-up lowercases a mixed-case address on write was not tested.
- Duplicate sign-up of the same email returns 422. A wrong password returns 401.
- The run never prints or stores a token. Everything the spike prints, every Better Auth log line, every `console.*` call and every SQL text goes through one scanner that knows all session, bearer, cookie, reset and invitation tokens seen; at the end it found 0 lines containing a token (307 lines scanned), and a deliberate canary string is detected by the same scanner. Not covered: the PgBouncer container log and the Postgres server log (not readable without docker, and statement logging is not on by default).

## What this means for ADR 0004 (owner decides)

Nothing found so far breaks the ADR: credentials, sessions, bearer revocation, callback capture and the non-owner role all work. Open: the pooled run. If PgBouncer works once fixed and the control and multiplexing checks pass, the ADR conditions are met. If they cannot be met, the options the task lists are the auth pool on the session pooler, Supabase Auth on the free plan, or our own implementation; none is started.

Recommended config to carry into P1-04 and P1-09 if accepted: `database: { dialect, type: "postgres", schemaName: "ps_auth", transaction: true }`, `bearer({ requireSignature: true })`, `verification.storeIdentifier: "hashed"`, `disabledPaths` for `/request-password-reset` and `/reset-password`, sign-up gated in `databaseHooks.user.create.before`, no `session.cookieCache`, no `backgroundTasks.handler`, telemetry off, `revokeSessionsOnPasswordReset: true`, session `expiresIn` 7 days with `updateAge` 1 day.
