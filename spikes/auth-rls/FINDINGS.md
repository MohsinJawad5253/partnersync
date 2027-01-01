# P1-01 findings: Better Auth under a non-owner role, through PgBouncer

Date: 2026-12-30. Throwaway spike; the code is in this folder, the numbers below come from running it. Sources are the installed library code under `node_modules` (paths relative to `better-auth/dist` unless stated) and the official docs, read 2026-12-30.

## Status of the six acceptance items

Result: items 1 to 6 all PASS through PgBouncer. `node run.mjs` exited 0 on two runs in a row from a clean state (the main session ran them after fixing the container; the builder's own runs were in the `SPIKE_DIRECT=1` development mode).

- PgBouncer 1.26.2 (image `edoburu/pgbouncer` pinned by digest, transaction mode, `max_prepared_statements = 0`).
- Environment problem found and fixed on the first attempt: with `host.docker.internal` in `DATABASE_URL` PgBouncer printed `server DNS lookup failed` (inside the container the name resolves only to an IPv6 address). The container now joins the Compose network `partnersync_default` and uses the service name `postgres:5432`. The README has the exact command.
- Through PgBouncer: 12 client connections used at most 5 backend connections (pool size 5; 3 or 4 were observed in different runs); a named prepared statement fails (`26000 prepared statement does not exist`) while Better Auth issued 0 named statements in 233; the tenant role gets permission denied on every `ps_auth` table through port 6432; the log scan saw 309 lines, 0 with a token, and the canary self-test works.
- Not scanned for tokens: the PgBouncer container log and the Postgres server log. Not tested: pool sizing under load, a cold start of PgBouncer after `DROP DATABASE ... WITH (FORCE)` in a long-lived setup.
- Findings a to h below were first measured in direct mode by the builder; the run through PgBouncer repeated the same checks and printed the same results for a to g.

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
Limit: `GET /api/auth/reset-password/:token?callbackURL=...` contains the token in the path, so it cannot be listed. It still answered 302 on the locked instance, called only with an invalid token (`abc`). In the installed source (`api/routes/password.mjs`, lines 130 to 133) it redirects in both cases: to the callback URL with `?error=INVALID_TOKEN` for an unknown or expired token, and with `?token=<the token>` for a valid one. So it tells anyone holding a token whether it is valid, and it echoes the token in the `Location` header. The valid case was not run. Consider also guarding it in a proxy or ignoring it, since our reset page will call our own endpoint.

### d. Can sign-up be gated by an invitation?

Yes, tested. Mechanism: `databaseHooks.user.create.before(user, context)` reads the header `x-invitation-token` from `context.request.headers` (HTTP request) or `context.headers` (a server-side `auth.api` call that passes `headers`) and returns `false` unless the token is valid. Results on the HTTP route:

- no header: 400 `FAILED_TO_CREATE_USER`, no user row;
- wrong token: 400, no user row (0 rows after both refusals);
- valid token: 200, user created.
- server-side `auth.api.signUpEmail` without headers: refused the same way.

The hook runs for every path that creates a user, so it covers the HTTP route and server-side calls. The token reaches the hook only through the headers of the request, not the body (the body schema is fixed). Limits (inferred from the hook signature, not tested): the hook can validate but cannot consume the invitation atomically with user creation, because it runs inside Better Auth's own transaction, not ours. Consuming it (single use) needs our own code, either in the same hook with a conditional update, or by doing sign-up through our own endpoint. A `hooks.before` middleware on `/sign-up/email` is the other documented option; I did not test it because the database hook already covers all paths.

### e. Can `sendResetPassword` return the token within the same request?

Yes. The callback is awaited: `api/routes/password.mjs` calls `ctx.context.runInBackgroundOrAwait(sendResetPassword(...))`, which awaits unless `advanced.backgroundTasks.handler` is set (it is not). Tested with a callback that sleeps 150 ms: after `await auth.api.requestPasswordReset(...)` the token was already captured, the call took about 156 ms (155 to 162 ms across runs).
Tested with our own endpoint `POST /admin/reset-link`: it runs `auth.api.requestPasswordReset` inside an `AsyncLocalStorage` scope; the callback writes the token to that scope; the endpoint returns it in its own response. 4 concurrent requests gave 4 distinct tokens and each token reset the right user (4 of 4). So "return the link once in the response and store only metadata" (P1-09) is possible, and with `storeIdentifier: "hashed"` nothing recoverable stays in the database.
Condition: never configure `backgroundTasks.handler`, or the callback runs after the response and the token would not be in the response.

### f. Which queries does Better Auth run?

Counted from the statement texts of the Better Auth pools (parameter values are never recorded):

- `select ... from ps_auth."user" ...` style reads, `insert into`, `update`, `delete from`, plus `begin`, `commit`, `rollback`.
- Transactions: only when `database.transaction: true` is set. In the object form `{ dialect, type, schemaName }` the default is off (`@better-auth/kysely-adapter` `createKyselyAdapter`: `transaction: db.transaction`, undefined). Observed with it on: `begin` 12, `commit` 11, `rollback` 1 on the main instance over the flows (the rollback is the refused duplicate sign-up or a refused reset, not tested which). Observed with it off: zero `begin`. A plain `new Pool()` passed as `database` gets transactions on, but then `schemaName` is not available. So set `transaction: true` explicitly.
- Named prepared statements: none (0 out of 233). `pg` only uses the unnamed extended protocol for parameterised queries, which PgBouncer supports in transaction mode. Confirmed end to end through PgBouncer: 233 statements, 0 named, and a deliberate named statement fails there.
- No `SET`, `set_config`, advisory locks, `LISTEN`/`NOTIFY` or savepoints appear.
- First use of each instance runs two read-only catalog queries as the Better Auth role: `SELECT pg_catalog.current_schemas(true)::text[]` and one `pg_namespace`/`pg_class`/`pg_attribute` introspection (`ns.nspname` ...). This is the runtime schema validation (`context/create-context.mjs:232`, `api/index.mjs` `onRequest`). It needed no extra grant and no CREATE right, so nothing had to be disabled. (`advanced.database.validateSchema: false` would turn it off; not needed.)
- Better Auth logged 6 lines at debug level in the whole run, none with a token. Warn lines: "Invalid password" for the two wrong-password sign-ins.
- Pool sizing note (not load-tested): a transaction holds one server connection for its duration. Keep the Better Auth pool `max` at or below PgBouncer's pool size and below its `max_client_conn` so queued work cannot starve a transaction.

### g. Versions, licence, Node

better-auth 1.7.32, licence MIT, `engines` not declared; pg 8.23.1; express 5.3.0; kysely 0.29.10 (needed to build the dialect for `schemaName`, pinned as a direct dependency); CLI package `auth` 1.7.32 (MIT, Node >= 22.12). Run on Node v24.24.0, Postgres 17.12. All pinned exactly in `package.json` and `pnpm-lock.yaml`. Better Auth telemetry is disabled in the config (`telemetry: { enabled: false }`, and `BETTER_AUTH_TELEMETRY=0` for the CLI).

### h. The generate command

Works: `pnpm exec auth generate --config auth.config.mjs --output sql/001_better_auth.generated.sql -y` with CLI package `auth` 1.7.32 (the docs say `npx auth@latest generate`). The `@better-auth/cli` package is at 1.4.21, is marked deprecated ("Package no longer supported") and depends on `better-auth` 1.4.21, so it does not fit 1.7.32. The CLI connects to the database to compare, so it needs read access to an empty database and a reachable Postgres; it prints, never runs, the SQL. With `schemaName` it starts the file with `create schema if not exists "ps_auth";` and qualifies every table name, as the docs say (https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema). The generated tables are `user`, `session`, `account`, `verification`, with camelCase quoted column names and a unique `email`.

## Other observations

- The first-use schema check, the dialect form of `database`, and `transaction` are the three things the docs did not make obvious. The docs (https://www.better-auth.com/docs/adapters/postgresql) show `schemaName` only inside the Kysely dialect form, not with a bare `Pool`; the task text's "pg Pool with schemaName" is that form (`new PostgresDialect({ pool })`).
- Email case: sign-in with `User1@Example.TEST` for an account created as `user1@example.test` succeeded (200). Whether sign-up lowercases a mixed-case address on write was not tested.
- Duplicate sign-up of the same email returns 422. A wrong password returns 401.
- The run never prints or stores a token. Everything the spike prints, every Better Auth log line, every `console.*` call and every SQL text goes through one scanner that knows all session, bearer, cookie, reset and invitation tokens seen; at the end it found 0 lines containing a token (about 309 lines scanned; the count varies slightly between runs), and a deliberate canary string is detected by the same scanner. Not covered: the PgBouncer container log and the Postgres server log (not readable without docker, and statement logging is not on by default).

## What this means for ADR 0004 (owner decides)

All six acceptance items pass, so the ADR's conditions are met: credentials, sessions, bearer revocation, reset-link capture in the same request and the non-owner role all work through a transaction-mode pooler with no named prepared statements.

Risks to carry into the design (the first two need a decision in P1-06 and P1-09):

- The session token is stored in plain text in `ps_auth.session`. Read access to that table is session theft unless `bearer({ requireSignature: true })` is on (tested: the raw database value is then rejected). Cookie sessions are signed too, but this was not tested here.
- The public reset route creates a usable link for anyone who knows an email unless it is disabled. Disabling it works, but `GET /reset-password/:token` cannot be disabled by path and answers 302.
- Sign-up gating validates the invitation in a hook but cannot consume it atomically (inferred, not tested). P1-08 must consume it in our own database function.
- `transaction: true` is off by default for the dialect form of `database` and must be set.
- Hosted behaviour was unproven when this spike ran (local twin only). Update 2027-01-01: the owner's hosted run of the identity proof (P1-13, `docs/identity-proof.md`) passed through both Supabase poolers for the product's Better Auth setup; this spike itself was not re-run there.

Recommended config to carry into P1-06 and P1-09: `database: { dialect, type: "postgres", schemaName: "ps_auth", transaction: true }`, `bearer({ requireSignature: true })`, `verification.storeIdentifier: "hashed"`, `disabledPaths` for `/request-password-reset` and `/reset-password`, sign-up gated in `databaseHooks.user.create.before`, no `session.cookieCache`, no `backgroundTasks.handler`, `revokeSessionsOnPasswordReset: true`. Session lifetime of 7 days sliding (`expiresIn`, `updateAge`) and telemetry off were not tested in the spike.
