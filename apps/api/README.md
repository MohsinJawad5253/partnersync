# @partnersync/api

The REST API (Express 5, TypeScript strict, ESM). All business logic lives here (CLAUDE.md). P1-05 is the skeleton: configuration, logger, request pipeline, route declarations, OpenAPI, CSRF, rate limiter. P1-06 adds Better Auth (sign-up, sign-in, sessions, bearer tokens, password change) and the bootstrap script; the identity routes of P1-07 to P1-09 add routes through `defineRoute` (`src/routes/declare.ts`) and list them in `src/routes/index.ts`.

## Run it

```sh
source scripts/dev-env.sh && pnpm install
pnpm --filter @partnersync/api build
# set the variables below in your shell (or a file you load yourself), then:
pnpm --filter @partnersync/api start       # node dist/server.js
curl http://127.0.0.1:4000/v1/health       # {"status":"ok"}
curl http://127.0.0.1:4000/v1/openapi.json
```

`session` and `org` routes use the real session resolver (Better Auth, `src/auth/session-resolver.ts`). The database roles, migrations and the local setup are described in `packages/db/README.md`.

## Configuration (`src/config.ts`)

`loadConfig(env)` is a pure function over the object it is given. A bad value stops the process with a message that names the variable and the rule and never the value. An unset variable and an empty one are the same.

| Variable              | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PS_ENV`              | yes      | `development`, `test` or `production`. No default, so a hosted instance cannot silently run as development.                                                                                                                                                                                                                                                                                                          |
| `PORT`                | no       | 1 to 65535. Default 4000.                                                                                                                                                                                                                                                                                                                                                                                            |
| `DATABASE_URL`        | yes      | `postgres://` URL of the app role (`partnersync_app`, never BYPASSRLS).                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_DATABASE_URL`   | yes      | `postgres://` URL of the auth role (`partnersync_auth`), used by Better Auth from P1-06.                                                                                                                                                                                                                                                                                                                             |
| `BETTER_AUTH_SECRET`  | yes      | At least 32 bytes of random text, not repetitive (for example `openssl rand -base64 48`). Never read from the database or the repository, never printed.                                                                                                                                                                                                                                                             |
| `BASE_URL`            | yes      | The public origin of the API, `http(s)://host[:port]`, no path. Must be `https` in production.                                                                                                                                                                                                                                                                                                                       |
| `TRUSTED_ORIGINS`     | no       | Comma-separated exact origins (`https://app.example.test`), no path, no wildcard. A cookie-authenticated request that changes data needs an `Origin` in this list. Required (not empty) in production.                                                                                                                                                                                                               |
| `SIGNUP_MODE`         | no       | `open` (local development and tests) or `invitation` (hosted). Default `invitation`, so a forgotten variable never opens sign-up. `open` is refused when `PS_ENV=production`.                                                                                                                                                                                                                                        |
| `TRUST_PROXY`         | no       | Number of reverse proxies in front of the API (Express `trust proxy` hop count). Default 0 = off: `X-Forwarded-For` is ignored.                                                                                                                                                                                                                                                                                      |
| `PROXY_SHARED_SECRET` | no       | The secret the web proxy (`apps/web`) sends in `x-ps-proxy-secret`. When set, a request that carries it may name the visitor's address in `x-ps-client-ip` and the rate limits count that address (see "Per-visitor rate limits behind the web proxy"). Unset: both headers are ignored. In production, at least 32 bytes and not repetitive if set (for example `openssl rand -base64 48`). Never logged or echoed. |
| `LOG_LEVEL`           | no       | `debug`, `info`, `warn`, `error` or `silent`. Default `info`.                                                                                                                                                                                                                                                                                                                                                        |

The API refuses to start when: `PS_ENV=production` with `SIGNUP_MODE=open`, an empty `TRUSTED_ORIGINS` or a non-https `BASE_URL`; the secret is shorter than 32 bytes or is repetitive; a URL or origin is malformed. Local placeholders are in the repository's `.env.example` (the secret is left empty on purpose: generate your own).

## Request pipeline (ADR 0025)

Every route is declared with `defineRoute({ method, path, auth, permission?, params?, query?, body?, response?, handler })`. `auth` is `public`, `session` or `org`; an `org` route must name a permission from the matrix in `@partnersync/domain`, and nothing else may.

1. Rate limit (if the route declares one), keyed by `req.ip`, or by the visitor address the web proxy names when it proves it knows `PROXY_SHARED_SECRET` (see "Per-visitor rate limits behind the web proxy").
2. Session (`public` routes skip it): the injected `SessionResolver`. None: 401 `unauthenticated`. The resolver says whether the session came from a cookie or a bearer token.
3. CSRF: a POST, PUT, PATCH or DELETE authenticated by a cookie needs an `Origin` equal to one of `TRUSTED_ORIGINS`; a missing, `null` or different origin gives 403 `origin_not_allowed`. Bearer sessions are not affected. A `public` change route is checked only when the request carries a `Cookie` header (a browser may then be acting with credentials we do not know about); with no cookie there is nothing to forge.
4. `org` routes: the organisation comes only from the `X-Organization-Id` header (missing or not a UUID: 400 `invalid_organization_header`), then `ps_identity.get_membership` runs on every request with no cache (no row: 404 `not_found`, the same as an unknown route), then `can(role, action)` (no: 403 `forbidden`).
5. Params, query and body are validated with Zod (400 `validation_failed`, with no field text), after authorisation, so a non-member cannot probe schemas.
6. The handler gets a context with only the validated input, the session or the `org` context (actor, organisation, membership, role) and `withOrg(fn)`. There is no `req`, so there is nothing to read an actor or organisation from the body with. `defineRoute` also refuses an input schema with a field such as `organizationId` or `actorUserId`.
7. The response is validated against its schema (use `z.strictObject`): a field that is not listed makes the request fail with 500 instead of leaking.

Errors always have the shape `{ "error": { "code", "message", "requestId" } }` (`@partnersync/contracts`). Unknown failures are logged (scrubbed) and answered with a fixed message.

## Better Auth (P1-06, ADR 0004)

Better Auth 1.7.32 handles credentials, sessions and bearer tokens only. Organisations, roles and invitations are our own tables. `src/compose.ts` wires the pieces (two pools, Better Auth, the session resolver, the mount); `server.ts` and the database tests both use it.

| File                           | What it does                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/auth/create-auth.ts`      | `buildAuthOptions` (every ADR 0004 condition, readable by tests) and `createAuth`                                            |
| `src/auth/endpoints.ts`        | the allowlist of endpoints that reach Better Auth, and the paths switched off with `disabledPaths`                           |
| `src/auth/mount.ts`            | mounts Better Auth before body parsing at `/v1/auth`; allowlist, rate limit, CSRF origin check, body limit, failure log      |
| `src/auth/session-resolver.ts` | `auth.api.getSession` for the request pipeline; says `cookie` or `bearer`; passes the renewed cookie of a sliding session on |
| `src/auth/invitation-gate.ts`  | the sign-up check for `SIGNUP_MODE=invitation`                                                                               |
| `src/auth/bootstrap-scope.ts`  | the one in-process path past that gate, used only by `src/bootstrap.ts`                                                      |
| `src/auth/reset-token.ts`      | `requestResetToken`: captures the reset token in memory for the call that asked; `RESET_TOKEN_LIFETIME_SECONDS` (P1-09)      |
| `src/auth/cli-config.ts`       | the config the Better Auth CLI `generate` reads (see "The committed SQL")                                                    |

### Endpoints under `/v1/auth`

Better Auth registers about 30 endpoints. Only these five are reachable; every other (method, path) pair is answered with the generic 404 by `mount.ts` before Better Auth sees it, and the known ones are also in `disabledPaths`. `src/auth/endpoints.test.ts` lists what the installed library registers and compares it with a list written out in the test, so a library upgrade that opens a new endpoint fails until a person decides.

| Method and path                 | Marking | Who may call it                                                          | What it does and its errors                                                                                                                                                               | Rate limit (per address) |
| ------------------------------- | ------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `POST /v1/auth/sign-up/email`   | public  | anyone (open mode) or the holder of a valid invitation (invitation mode) | creates the user and a session; 400 `FAILED_TO_CREATE_USER` when refused (the same answer for every reason), 422 duplicate email, 400 bad input                                           | 5 per hour               |
| `POST /v1/auth/sign-in/email`   | public  | anyone                                                                   | cookie and `set-auth-token` header; 401 `INVALID_EMAIL_OR_PASSWORD` (same for a wrong password and an unknown email)                                                                      | 10 per 10 minutes        |
| `POST /v1/auth/sign-out`        | session | the session owner                                                        | ends that session; idempotent; a cookie request needs a trusted Origin (403 `origin_not_allowed`)                                                                                         | 300 per minute           |
| `GET /v1/auth/get-session`      | session | anyone                                                                   | the session and user, or `null`; renews a sliding session                                                                                                                                 | 300 per minute           |
| `POST /v1/auth/change-password` | session | the session owner                                                        | changes the password and ends every session of the person, the current one included (the person signs in again); 400 for a wrong current or too short new password; 401 without a session | 10 per 10 minutes        |

All of them: 429 `rate_limited` with `Retry-After` in the contract error shape, 403 `origin_not_allowed` for a request with a Cookie header and no trusted Origin, 400 for a body that is not JSON, 413 over 16 kB. Better Auth's own error bodies (`{ code, message }`) are passed through unchanged for its own failures (for example its own origin check answers 403 `MISSING_OR_NULL_ORIGIN` to a sign-in request that has no Origin header, before our layers see it); errors made by our layers use the contract shape. The public reset endpoints (`/request-password-reset`, `/reset-password`) and `GET /reset-password/:token` are closed: resets are Admin-created links (P1-09).

Better Auth's sign-in answers "wrong password" and "unknown email" with the same status and body. Sign-up answers 422 for an email that already exists, which tells a caller that the email is registered: a known limit, limited by the sign-up rate limit; in invitation mode it still needs no token to learn that. (Mitigation if it matters: a precheck before Better Auth; not built.)

### Sessions

7 days, sliding (`expiresIn` 7 days, `updateAge` 1 day): a session used after a day is extended to 7 days again in the database. A cookie client gets the renewed cookie in the response of whichever route resolved the session; a bearer client has no cookie, its expiry lives in the database. Cookie attributes: `HttpOnly`, `SameSite=Lax`, `Secure` when `PS_ENV=production`. There is no cookie cache, so revocation (sign-out, password change or reset, a deleted row) takes effect on the next request. The session token is stored in plain text in `ps_auth.session` (accepted risk, ADR 0004 condition 2); `bearer({ requireSignature: true })` makes the raw database value useless as a bearer token. No client address is read or stored (`advanced.ipAddress.disableIpTracking`): Better Auth would take it from `X-Forwarded-For`, which a client can forge. Our rate limits key on `req.ip`, which honours `TRUST_PROXY` only when it is configured. Better Auth's own rate limiter is off for that reason; ours covers the five endpoints above.

`via` is `bearer` when the request has an `Authorization: Bearer ...` header; the Cookie header of such a request is then not shown to Better Auth, so only the bearer token can have authenticated it and the CSRF check that bearer requests skip cannot be sidestepped by a valid cookie.

### Sign-up

`SIGNUP_MODE=open` (local development and tests): anyone may sign up. `SIGNUP_MODE=invitation` (hosted, and the default when unset): the `databaseHooks.user.create.before` hook reads the header `x-invitation-token` (a body field cannot carry it), hashes it with SHA-256, asks `ps_identity.preview_invitation` (app role) and requires a valid invitation whose masked email equals the masked email of the person signing up (first character, `***`, `@domain`, compared in lower case). It only validates: `accept_invitation` (P1-08) consumes the invitation and does the exact email check. Any refusal, and any failure of the check itself, gives the same generic 400 and creates no user row. Limit (ADR 0025): a person whose email has the same first character and domain as the invited one can create an account, but cannot join the organisation.

### Bootstrap: the first Admin and organisation

Run by the owner in their own terminal, never by an agent and never as part of the API. All input comes from environment variables (never the command line, which would show in process lists and shell history); the script refuses any argument. It prints only the new organisation id and the user id.

```sh
source scripts/dev-env.sh && pnpm --filter @partnersync/api build
# the API's own variables (DATABASE_URL, AUTH_DATABASE_URL, BETTER_AUTH_SECRET, BASE_URL, PS_ENV, SIGNUP_MODE, ...) plus:
export BOOTSTRAP_ORG_NAME='Example Organisation'
export BOOTSTRAP_ADMIN_EMAIL='admin@example.test'
export BOOTSTRAP_ADMIN_PASSWORD='...at least 12 characters, typed by you...'
export BOOTSTRAP_DATABASE_URL='postgres://...'   # may execute ps_identity.create_organization
pnpm --filter @partnersync/api bootstrap
unset BOOTSTRAP_ADMIN_PASSWORD BOOTSTRAP_DATABASE_URL
```

- `BOOTSTRAP_DATABASE_URL`: hosted, only the migration role, typed by the owner (the app role has no EXECUTE on `create_organization`). Locally, the migrator URL, or the app role after `node tools/db-dev/local-grants.mjs`. Agents never get a hosted URL.
- `BOOTSTRAP_ADMIN_NAME` is optional (default `Administrator`).
- It creates the user through Better Auth's server-side API inside `runInBootstrapScope`, the only path past the invitation gate, then calls `create_organization`. The session that sign-up opens is deleted again.
- If a user with that email already exists their password is not touched (and the password you give is not compared); the script creates a new organisation for them. Each run creates one organisation. If the organisation step fails after the user step, run it again: the user is reused.
- On failure it prints a stage (`configuration`, `user` or `organization`) and, for a database error, the SQLSTATE. Never a value, an email, a password or a URL.
- `src/auth/bootstrap-scope.ts` explains why HTTP cannot reach it; `src/bootstrap.db.test.ts` tries headers, body fields and query values against the API in invitation mode.

### The committed SQL

`packages/db/migrations/0002_better_auth_tables.sql` must equal what the Better Auth CLI prints for the final configuration. `src/auth/schema.db.test.ts` runs `auth generate` (CLI package `auth` 1.7.32, read through `src/auth/cli-config.ts`, which builds the same options as the API) against an empty throwaway database and compares the statements. To look at the output by hand: `PS_GENERATE_DATABASE_URL=<an empty local database> node apps/api/node_modules/auth/dist/index.mjs generate --config src/auth/cli-config.ts --output /tmp/x.sql -y` from `apps/api`. If the configuration ever needs a table change, add a NEW migration; never edit 0002.

### Known limits

- Rate limits are in memory and per address, per process (ADR 0025); there is no limit per account, so a guessing attack spread over many addresses is not slowed down.
- Better Auth's passwords use its default scrypt settings; the minimum length is 12, the maximum 128.
- Better Auth's own error bodies differ from the contract shape (`{ code, message }`).
- The reset token lifetime is one hour, Better Auth's own default. P1-09 did not change it: `create-auth.ts` writes the same number out (`resetPasswordTokenExpiresIn: RESET_TOKEN_LIFETIME_SECONDS`), a test asserts it, and a reset link expires at the same moment as the token behind it.
- Hosted behaviour through the real Supabase poolers is checked by the identity proof (P1-13, `docs/identity-proof.md`; passed on one free project on 2027-01-01), not by these tests.

## Extension point for Better Auth

`createApp({ mountBeforeBody })` calls your function with the Express app after the request id, headers, request log and the blocked routes, and before `express.json()`. `compose.ts` mounts Better Auth there with `mountAuth`. Whatever is mounted there is not covered by the pipeline: it must be listed as an `ExternalRoute` in the coverage test (`AUTH_EXTERNAL_ROUTES`) and bring its own CSRF and rate limit. `GET /v1/auth/reset-password/:token` is answered with the generic 404 before that point (`src/routes/blocked.ts`), tested with a valid token.

## Organizations and members (P1-07)

| Method and path              | Auth    | Permission           | Who may call it | Success | Errors                                                                              | Audit event                                                                                            |
| ---------------------------- | ------- | -------------------- | --------------- | ------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET /v1/me`                 | session | none                 | any signed-in   | 200     | 401                                                                                 | none                                                                                                   |
| `GET /v1/organizations`      | session | none                 | any signed-in   | 200     | 401                                                                                 | none                                                                                                   |
| `GET /v1/organization`       | org     | `org.view`           | every role      | 200     | 400 header, 401, 404 not a member                                                   | none                                                                                                   |
| `GET /v1/members`            | org     | `member.list`        | Admin           | 200     | 400 header, 401, 403, 404                                                           | none                                                                                                   |
| `PATCH /v1/members/:userId`  | org     | `member.change_role` | Admin           | 200     | 400 header, body or id, 401, 403, 404 (also another organisation), 409 `last_admin` | `member.role_changed`; for a demoted Admin also `invitation.revoked_creator_lost_admin` per invitation |
| `DELETE /v1/members/:userId` | org     | `member.remove`      | Admin           | 204     | 400 header or id, 401, 403, 404 (also another organisation), 409 `last_admin`       | `member.removed`; for a removed Admin also `invitation.revoked_creator_lost_admin` per invitation      |

- `GET /v1/me` and `GET /v1/organizations` need a session but no organisation header. The caller's name and email come from the session (the app role cannot read the auth tables). `GET /v1/organizations` is `ps_identity.list_my_memberships`.
- `GET /v1/members` is `ps_identity.list_org_members`, which only checks that the caller is a member of the organisation; the declared permission `member.list` is what keeps Program Manager, Finance and Viewer out (403).
- `:userId` is the Better Auth user id (1 to 200 of `A-Z a-z 0-9 _ -`; anything else is 400). The target is looked up inside the organisation of the header under row-level security, so another organisation's user and an unknown user are the same 404.
- PATCH body: `{ "role": "admin" | "program_manager" | "finance" | "viewer" }`, nothing else. The same role again is 200 with `changed: false`, writes nothing and no audit row.
- Rules (`src/members/manage.ts`), one transaction, audit rows included:
  - Last-Admin guard: every Admin row of the organisation is locked (`select ... for update`, ordered by id) first, then the Admins are counted in a second statement, and a change that would leave no Admin is `409 last_admin`. A person may remove or demote themselves when another Admin remains. After the lock the actor is read again (a removed actor gets 404, one who is no longer allowed 403), so a request that waited for the lock cannot act with a role it has lost.
  - Removing or demoting an Admin revokes the pending invitations that person created in this organisation (not accepted, not revoked), one `invitation.revoked_creator_lost_admin` audit row each; `member.role_changed` and `member.removed` record the count (`invitations_revoked`). Changing a non-Admin touches no invitation.
  - Removing a member deletes the membership; their reset-link rows go with it (`ON DELETE CASCADE`, migration 0006). BEFORE the delete, each open (unused, not cancelled, not expired) link for them is cancelled with its own `reset_link.cancelled` audit row (reason `member_removed`, actor: the Admin), so the audit log keeps what the cascade removes. `member.removed` records `reset_links_cancelled`, the number of those links.
  - Removing or demoting an Admin also cancels every open reset link that person CREATED (for any member of the organisation), one `reset_link.cancelled` row each (reason `creator_lost_admin`), in the same transaction. `member.role_changed` and `member.removed` record the count as `reset_links_cancelled_as_creator` (only when the person was an Admin). A link therefore never outlives its creator's Admin role. The create route reads the caller's role again under a share lock on the Admin rows, the same lock order as the last-Admin guard (no deadlock: tested over many rounds), so a link created while its creator is being removed or demoted is either cancelled by that change or refused (404 or 403).
  - No role or membership is cached: the next request of a removed person is 404 and of a demoted person 403.
- Migration `0006_member_grants.sql` gives the app role `UPDATE (role)` and `DELETE` on `memberships`, `UPDATE (revoked_at)` on `invitations`, each with a policy limited to the organisation of the transaction, and changes the foreign key `reset_links_membership_fk` to `ON DELETE CASCADE`. Nothing else changes.
- Tests: `src/members/members.db.test.ts` (`pnpm test:db`; real HTTP, directly and through the pooler), `src/routes/identity-routes.test.ts`, and `packages/db/src/identity-schema.db.test.ts` for the grants.

## Invitations (P1-08)

An Admin invites a person by email and role, the person previews the link, signs up (when sign-up is by invitation) and accepts. No email is sent: the Admin copies the token (or a link that carries it) to the person.

| Method and path                             | Auth    | Permission          | Who may call it | Success | Errors                                                                                                                                                     | Audit event                                                    |
| ------------------------------------------- | ------- | ------------------- | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `POST /v1/invitations`                      | org     | `member.invite`     | Admin           | 201     | 400 header or body, 401, 403, 404                                                                                                                          | `invitation.created`                                           |
| `GET /v1/invitations`                       | org     | `invitation.list`   | Admin           | 200     | 400 header, query or cursor, 401, 403, 404                                                                                                                 | none                                                           |
| `POST /v1/invitations/:invitationId/revoke` | org     | `invitation.revoke` | Admin           | 200     | 400 header or id, 401, 403, 404 (also another organisation), 409 `invitation_not_pending`                                                                  | `invitation.revoked`                                           |
| `POST /v1/invitations/preview`              | public  | none                | anyone          | 200     | 400 body, 404 `not_found` (unknown, expired, revoked and used are the same answer), 429                                                                    | none                                                           |
| `POST /v1/invitations/accept`               | session | none                | any signed-in   | 200     | 400, 401, 403 `invitation_email_mismatch` (or CSRF), 404, 409 `invitation_used` or `already_member`, 410 `invitation_expired` or `invitation_revoked`, 429 | `invitation.accepted` and `member.added` (by the SQL function) |

- Create: body `{ email, role }` only (the organisation is the header, the creator is the session; any other field is 400). The email is validated and stored in lower case. The token is 256 bits from `crypto.randomBytes`, URL-safe base64 without padding (43 characters). Only its SHA-256 (32 bytes) is stored. Expiry is 7 days after the injected clock (UTC). The response is `{ id, token, role, expiresAt }`: the only place the token ever leaves the server. It never repeats the email. The audit row holds the invitation id, the role and the expiry, never the email, the token or the hash.
- Create and revoke read the caller's role again inside their transaction (a share lock on their membership row). An Admin who is demoted or removed at the very moment their request runs is refused (403 or 404), so a new invitation never outlives its creator's Admin role (members/manage.ts revokes the Admin's open invitations in its own transaction and waits for this lock).
- List: newest first by `(created_at, id)`; `limit` (default 50, 1 to 100) and an opaque `cursor` (the same keyset cursor as the audit log). Each item has `id`, `email`, `role`, `status`, `createdAt`, `expiresAt`, `acceptedAt`, `revokedAt` and `createdByUserId`. Never the token or its hash.
- Revoke: one conditional `UPDATE ... WHERE accepted_at IS NULL AND revoked_at IS NULL`. It is not idempotent on purpose: revoking again, or revoking an accepted invitation, is `409 invitation_not_pending` and writes nothing (the end state is the same, but the caller learns that nothing changed and there is no second audit row). An invitation that only expired can be revoked. Another organisation's id and an unknown id are the same 404.
- Preview and accept take the token in the request BODY, never in a URL (so it cannot land in an access log, a browser history or a Referer header). Every response of the API carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer` (`src/middleware.ts`); tests check it on create, preview and accept, errors included. The request log records the route pattern only.
- Accept calls `ps_identity.accept_invitation(hash, user)` for the user of the session. The function writes the audit rows itself; the API does not write them again.

### Statuses

| Status in the list | Meaning                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `accepted`         | `accepted_at` is set. Wins over every other state.                                                  |
| `revoked`          | `revoked_at` is set (by an Admin, or because its creator lost the Admin role). Wins over `expired`. |
| `expired`          | `expires_at` is not after the application clock.                                                    |
| `pending`          | none of the above.                                                                                  |

The list computes the status with the injected application clock. `preview_invitation` and `accept_invitation` use the database clock (`now()`); in production both are real time.

| `accept_invitation` status                | API answer                                                                                                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted`                                | 200 `{ organizationId, role }`                                                                                                                                                                                 |
| `already_accepted` (the same person)      | Never grants access by itself. `get_membership` is read on this request: a current member gets 200 with their CURRENT role; a person who was removed since gets 404 `not_found`, exactly like an unknown token |
| `already_member`                          | 409 `already_member`; the error body has `details: { organizationId, role }` (they are members, so nothing is leaked)                                                                                          |
| `not_found`                               | 404 `not_found`                                                                                                                                                                                                |
| `expired` / `revoked`                     | 410 `invitation_expired` / 410 `invitation_revoked`                                                                                                                                                            |
| `used` (someone else already accepted it) | 409 `invitation_used`                                                                                                                                                                                          |
| `email_mismatch`                          | 403 `invitation_email_mismatch`                                                                                                                                                                                |

The function checks in this order: unknown token, the same person again, email, used, revoked, expired, already a member. So a caller whose email does not match learns nothing about the invitation's state (a used invitation also gives `invitation_email_mismatch` to everyone but its user). `used` is reachable only by an account whose email differs from the acceptor's by case alone (Better Auth stores lower case and emails are unique, so normally it cannot happen); the tests make such an account with SQL.

A removed or demoted Admin's unused invitations are revoked by P1-07 (`invitation.revoked_creator_lost_admin`): preview is then 404 and accept is `410 invitation_revoked` for the matching person.

After a successful `accepted` the route runs `AFTER_ACCEPT_HOOKS` (`src/invitations/after-accept.ts`). That list has one entry: `cancelOpenResetLinksElsewhere` (P1-09, see "Admin reset links").

### Rate limits

Per client address, in memory, per process (`src/rate-limit.ts`, `ROUTE_LIMIT_DEFAULTS`). The key is the address Express reports (`req.ip`): with `TRUST_PROXY` unset the socket address, so a forged `X-Forwarded-For` changes nothing; with `TRUST_PROXY=N` the address N hops from the front. The limit is checked before the session or the body is read, so a signed-out flood is counted too. A blocked request is `429 rate_limited` in the contract error shape with `Retry-After`.

| Route                          | Limit                         |
| ------------------------------ | ----------------------------- |
| `POST /v1/invitations/preview` | 30 per address per 10 minutes |
| `POST /v1/invitations/accept`  | 10 per address per 10 minutes |

CSRF: a request with a cookie session (accept) or with a `Cookie` header (preview) needs an `Origin` from `TRUSTED_ORIGINS`; a bearer request or a script without cookies does not.

### Known limits (documented)

- **Emails are not verified; having the link is the proof.** Anyone who holds an invitation token and whose account email equals the invited one can join. The API never checks that the person owns the mailbox. The Admin must send the link only to the right person.
- The sign-up header check compares MASKED emails (`preview_invitation` never returns the full address), and `accept_invitation` compares the FULL email: a link holder whose email has the same mask (same first character and domain) can create an account but cannot join (ADR 0025, accepted by the owner for Phase 1, no new function).
- Limits are per address and per process (see above); several instances multiply them.
- A token for a deleted organisation is not reachable: `invitations.organization_id` references the organisation with `ON DELETE RESTRICT` and no route deletes an organisation.

Tests: `src/routes/invitations.test.ts` (no database: declarations, schemas, permissions, rate limits with a forged `X-Forwarded-For`, log scan), `src/invitations/invitations.db.test.ts` (every route against the four roles, a non-member and a signed-out caller; every invitation case; simultaneous accepts, revokes and an accept racing a revoke; rollback when the audit row fails; the removed-person and removed-Admin cases) and `src/invitations/invitation-flow.db.test.ts` (the whole flow in invitation mode: bootstrap, invite, sign up, accept, change role, remove, 404 on the next request; sign-up succeeds but acceptance fails and the person retries). Both run directly and through the pooler.

## Admin reset links (P1-09, ADR 0004 condition 3, ADR 0025)

There is no email. An Admin creates a link for a member who belongs to no other organisation and hands it over by a channel of their own; the person uses it to set a new password. The code is in `src/reset-links/` and `src/routes/reset-links.ts`; the public Better Auth reset endpoints (`/request-password-reset`, `/reset-password`) and `GET /reset-password/:token` stay closed.

| Method and path                        | Who may call it                    | Permission          | Errors                                                                                                                                                                                                  | Audit event                                                                                                    |
| -------------------------------------- | ---------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `POST /v1/members/:userId/reset-links` | Admin of the organisation (header) | `reset_link.create` | 400 header, 401, 403 (not an Admin, also an Admin demoted while the request runs), 404 (not a member here, or unknown, or the creator was removed while the request runs), 409 `reset_not_allowed`, 429 | `reset_link.created`, and `reset_link.cancelled` (`replaced`)                                                  |
| `POST /v1/reset-links/use`             | anyone holding a link (public)     | none: the secret    | 400 `reset_link_invalid` (every unusable link, and every failure after the claim), 400 `validation_failed` (weak password or malformed body, link untouched), 413, 429                                  | `reset_link.claimed` then `reset_link.used`, or `reset_link.failed` (actor: the person whose password changes) |

Create answers `201 { id, token, expiresAt }`; use answers `204`. Both set `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on every response, error responses included (`middleware.ts`). Limits per address and per process: create 20 and use 10 per 10 minutes (`ROUTE_LIMIT_DEFAULTS`).

### The token

`<organisation id>.<link id>.<secret>` (`src/reset-links/token.ts`). The organisation id and link id say where to look and prove nothing; the secret is the token Better Auth issued for the person (24 characters of `A-Z a-z 0-9`). The token is returned ONCE, in the response that creates the link, and is only ever in a response or request BODY (never a URL, so never an access log or a Referer header).

**What is stored: the SHA-256 of the secret only** (`reset_links.token_hash`, 32 bytes, unique; migration 0007). The secret itself is never stored, in our tables, the audit log or a log line, so a read of the database (a backup, an Admin with database access, an SQL injection) does not give anyone a usable link. Better Auth keeps its own copy of the token, hashed (`verification.storeIdentifier: "hashed"`). There is no encryption key, because nothing is stored in a form that needs one.

Lifetime: one hour, Better Auth's own default (`RESET_TOKEN_LIFETIME_SECONDS`, see Known limits under Better Auth). `expires_at` is the application clock plus that lifetime; "expired" is checked against the same application clock (injectable in tests), while `used_at` and `cancelled_at` are the database's `now()`.

### Creating a link

1. The target must be a member of THIS organisation (`list_org_members`), else the usual 404.
2. The target must belong to exactly one organisation, this one (`list_my_memberships`). A person in several organisations and an Admin who picks themselves get the same answer: `409 reset_not_allowed`, one fixed message, so a refusal never reveals that someone belongs to another organisation. Both questions are always asked, and Better Auth is not called for a refused request.
3. `requestResetToken(auth, email)` calls `auth.api.requestPasswordReset` on the server, the token is captured in memory by `sendResetPassword` and never logged or stored. Better Auth writes its verification row in its own database BEFORE our transaction starts, so if our transaction then fails (a lost race, a failed audit insert), that token simply expires unused after an hour and nobody ever saw it.
4. One transaction in the organisation: the caller's Admin role is read again under a share lock on the Admin rows (the locking order of `members/manage.ts`, so a demotion that is in flight cannot slip a link through and the two cannot deadlock), the target's membership is locked, the single-organisation rule is checked again, any open link of that membership is cancelled (`reset_link.cancelled`, reason `replaced`), the new link is inserted and `reset_link.created` is written (membership id and expiry only: no token, no hash, no email). An advisory lock per membership makes two simultaneous creates for one person run one after the other, so exactly one link stays open.

### Using a link

Public, no session; the organisation comes from the token and everything runs inside `withOrg(<that organisation>)`. The flow **fails closed**: once the link is spent it never works again, whatever happens afterwards (`reset-links/use.ts`).

1. **Transaction 1, validate and claim.** Parse the token strictly, load the link and its membership, compare `sha256(secret)` with `token_hash` in constant time, check not used, not cancelled and not expired, recheck NOW that the person belongs to exactly this one organisation, check the new password against the sign-up rules (12 to 128 characters). A weak password (`400 validation_failed`) or any refusal up to here leaves the link untouched. Then CLAIM the link with one conditional `UPDATE ... SET used_at = now() WHERE used_at IS NULL AND cancelled_at IS NULL AND expires_at > <now>` and write `reset_link.claimed` in the same transaction. Two or more simultaneous uses: exactly one claim wins, the others wait for it, find no row and get the generic failure. COMMIT.
2. **Better Auth.** Only after that commit, `auth.api.resetPassword` runs. It consumes its own single-use token, sets the password and deletes every session of the person in one transaction of its own (`revokeSessionsOnPasswordReset: true`).
3. **Transaction 2, the outcome.** On success `reset_link.used` is written (`used_at` is the moment of the claim). If Better Auth refuses, `reset_link.failed` (reason `auth_error`) is written, best effort; if that write fails too, the event `reset_link.failed_audit_failed` is logged with the request id only. The link STAYS spent: it is never un-claimed and nothing compensates; the Admin creates a new link. The answer to the caller is the generic failure.

**A `reset_link.claimed` row with no `reset_link.used` row means the outcome is UNKNOWN.** Better Auth may or may not have changed the password (for example the connection was lost after Better Auth committed, or the process stopped between the steps, or the `used` row could not be written, which is logged as `reset_link.used_audit_failed` and answered with the generic failure). A `reset_link.failed` row means only that the call to Better Auth raised an error; it does not prove the password is unchanged (Better Auth can commit and the call can still throw, for example when the connection is lost), so a failed row does not settle the outcome either. In every case the link cannot be used again. This replaces the first design of P1-09 (one transaction with the Better Auth call inside), which could leave a link usable after a crash. The actor of the `reset_link.*` rows written here is the membership's own user id read from the database row, never from the request: this route has no session, which is the one documented exception to "the actor comes from the session".

**The generic failure.** A malformed token, an unknown link, a wrong secret, a used, cancelled or expired link, a person who is now in several organisations or was removed (their link rows go with the membership) and a refusal by Better Auth are ALL `400 reset_link_invalid` with the message "This reset link is not valid", so nothing tells an outsider why. The only different answer is a password that breaks the rules: `400 validation_failed`, and only after the link has been checked, so it needs a valid link and does not consume it.

### Cancellation when a person joins another organisation

After a successful accept, `cancelOpenResetLinksElsewhere` (`invitations/after-accept.ts`) cancels the person's open links in each OTHER organisation they belong to, one transaction per organisation, with one `reset_link.cancelled` row per link (reason `joined_another_org`, actor: the person who joined). Open means not used, not cancelled and not expired. This is cleanup: the recheck when a link is used is the guarantee. A failure of the cleanup never fails the accept (the invitation is consumed already); it is logged as the event `reset_link.cleanup_failed` with the request id only.

### Known limits

- **An Admin who creates a link can use it themselves** and so choose the person's password and sign in as them. The audit log shows it (`reset_link.created` by the Admin, `reset_link.used` with the member as actor, and the member's sessions are all revoked), and a test documents it, but nothing prevents it. This is the accepted trade-off of a link without email (ADR 0004).
- The link is a bearer credential: whoever holds the token and uses it first wins. It is shown once; if it is lost, the Admin creates a new one (which cancels the old one).
- The single-organisation recheck is a point-in-time check inside the transaction. A person who accepts an invitation into a second organisation in the same instant a link is being used can still finish that one use.
- A claimed link whose reset has no `reset_link.used` row has an unknown outcome (see "Using a link"); the person is told the generic failure even if Better Auth did change the password, and the Admin must create a new link when the old password no longer works. Better Auth's own token for such a link is consumed or expires within the hour.
- A link is claimed, so no longer cancellable, while Better Auth is running: removing or demoting its creator during that short window cannot stop that one reset.
- The refusal of create is identical for every reason, but the response time is not measured: an Admin cannot learn from the body whether a person is in another organisation, and the timing difference between the two refusals is one extra query.
- Better Auth's own token for a replaced or cancelled link stays in its verification table until it expires (one hour). It cannot be used: the public endpoint is closed and our route needs the matching link row.
- Limits are per address and per process; several instances multiply them.

Tests: `src/reset-links/token.test.ts` and `src/routes/reset-links.test.ts` (no database: token shape, declarations, the permission pipeline, CSRF, rate limits with a forged `X-Forwarded-For`) and `src/reset-links/reset-links.db.test.ts` (the real Better Auth and a migrated throwaway database, directly and through the pooler: every role, a non-member and a signed-out caller; the refusals compared body for body; the stored row and audit rows; replacement; simultaneous creates and simultaneous uses over many rounds; expiry by the clock; binding of a secret to its link, organisation and person; tampered and malformed tokens; weak passwords; the several-organisations recheck; cancellation when joining another organisation and the failure of that cleanup; the blocked GET route with a real secret; sessions revoked and the new password working; audit failures; no secret in the log or an audit row).

## Audit log (P1-10, ADR 0015)

Every change to identity data writes an audit row in the same transaction. The table is append-only (migrations 0003 to 0005: no UPDATE, DELETE or TRUNCATE privilege for any role, including the owner, who gets `42501` permission denied; the triggers are a second barrier, described exactly in ADR 0024). The code is in `src/audit/`.

### How to write an event

```ts
await ctx.withOrg(async (tx) => {
  await tx.query("update ..."); // the change
  await writeAudit(tx, ctx.org, {
    // its audit row, same tx
    action: "member.role_changed",
    entityType: "membership",
    entityId: membershipId,
    before: { membership_id: membershipId, user_id: userId, role: "viewer" },
    after: { membership_id: membershipId, user_id: userId, role: "finance" },
  });
});
```

- Pass the transaction handle of `ctx.withOrg` and `ctx.org`. The actor and the organisation are stamped from `ctx.org` only. The event type has no actor or organisation field (a type test proves it), and row-level security also requires the organisation to be the one of the transaction.
- Do not catch the error. If the audit insert fails, the transaction rolls back and the change is not saved. A route that changes data without calling `writeAudit` in the same transaction is a bug that review and the route's own test must catch; nothing detects it automatically.
- `entityType` must be the one that belongs to the action (checked by type and at run time).

### The catalogue

Actions are listed in `@partnersync/contracts` (`AUDIT_ACTION_ENTITY`) and each has an allowlist in `src/audit/catalogue.ts`. The first three are written by the SQL functions and keep the exact strings of migration 0004.

| Action                                  | Entity       | Written by                                                                                        |
| --------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| `organization.created`                  | organization | `ps_identity.create_organization`                                                                 |
| `member.added`                          | membership   | `create_organization`, `accept_invitation`                                                        |
| `invitation.accepted`                   | invitation   | `ps_identity.accept_invitation`                                                                   |
| `member.role_changed`                   | membership   | the API (P1-07)                                                                                   |
| `member.removed`                        | membership   | the API (P1-07)                                                                                   |
| `invitation.created`                    | invitation   | the API (P1-08)                                                                                   |
| `invitation.revoked`                    | invitation   | the API (P1-08)                                                                                   |
| `invitation.revoked_creator_lost_admin` | invitation   | the API (P1-07, when an Admin is demoted or removed)                                              |
| `reset_link.created`                    | reset_link   | the API (P1-09)                                                                                   |
| `reset_link.claimed`                    | reset_link   | the API (P1-09): the link was spent, before Better Auth is called                                 |
| `reset_link.used`                       | reset_link   | the API (P1-09): Better Auth reset the password                                                   |
| `reset_link.failed`                     | reset_link   | the API (P1-09): Better Auth refused after the claim (reason `auth_error`)                        |
| `reset_link.cancelled`                  | reset_link   | the API (P1-09; reasons `replaced`, `joined_another_org`, `member_removed`, `creator_lost_admin`) |

To add an action: add it to `AUDIT_ACTION_ENTITY`, add its allowlist to `AUDIT_ALLOWLIST` (a type error and a test remind you), and add the row here.

### The personal-data rule

`before` and `after` hold non-personal fields only (ADR 0015): ids, roles, status words, expiry and revocation times, counts and flags. Never a name, an email, a phone number, a token, a password, a cookie or a note typed by a person. `writeAudit` throws a `TypeError` (before any SQL, with a message that never repeats a value) on:

- a key that is not on the allowlist of that action;
- a key whose name contains `email`, `name`, `token`, `password`, `secret`, `cookie`, `hash`, `authorization` or `phone`, even if someone listed it;
- a value that looks like an email address or a long token (32 or more characters of the base64, base64url or hex alphabet), except in `uuid` and `userId` keys, which are checked by their own strict shape (a Better Auth user id is 32 random characters and is not secret);
- a value of the wrong kind: every key has a kind (`uuid`, `userId`, a fixed list, `timestamp`, `count`, `flag`), and there is no free-text kind.

ADR 0015 asks for one classification list in `packages/domain` and a test that fails for an unclassified field. That list does not exist yet (it needs the MOU and payment fields of later phases). For the identity phase the per-action allowlist above plays that role and is stricter: a key that is not listed is refused, and there is no free-text kind. When the domain list is built, the allowlist should be derived from it. A user id stays in old rows after a person is pseudonymised or removed (ADR 0015: the id is kept).

### Reading it: `GET /v1/audit-log`

Admin only (`audit_log.read`). Newest first, by `(created_at, id)`. Query: `limit` (default 50, 1 to 100), `cursor` (opaque: pass back `nextCursor`), `action` and `entityType` (both must be in the catalogue). The response is `{ items: [{ id, action, entityType, entityId, actorUserId, before, after, createdAt }], nextCursor }`, with `createdAt` in UTC at the stored microsecond. Errors: 400 (header, filter, limit or cursor not valid), 401, 403 (not an Admin), 404 (not a member).

The cursor is the base64url of the last row's time and id. It is not signed, because it holds nothing secret: any well-formed cursor is accepted and can only choose where, in the caller's own organisation, the next page starts. It is bound as typed parameters next to a separate organisation filter and row-level security, so it cannot widen the query. Anything that is not the exact canonical encoding of a valid time and id is refused with 400.

## Logging (`src/logger.ts`)

JSON lines on stdout. Fields named like `authorization`, `cookie`, `token`, `password`, `secret`, `email`, `session`, `databaseUrl` are replaced by `[redacted]`; strings are scrubbed for email-like text, `Bearer` values, credentials in URLs and runs of 24 or more token characters (UUIDs are kept). Bodies and query strings are never logged. A request is logged as method, route **pattern** (never the raw path, because some paths carry a token), status, duration and request id.

## Rate limiter (`src/rate-limit.ts`)

`createRateLimiter({ limit, windowMs })`: fixed window, in memory, bounded (`maxKeys`, default 10 000: expired windows go first, then the oldest keys). The key is the address Express reports (`req.ip`): with `trust proxy` off that is the socket address, so a forged `X-Forwarded-For` changes nothing; with `TRUST_PROXY=N` it is the address N hops from the front, read from the right of `X-Forwarded-For` (https://expressjs.com/en/guide/behind-proxies.html, checked 2026-12-30). IPv6 addresses are keyed by their /64. Limits are per process: with several instances the real limit is higher (ADR 0025).

### Per-visitor rate limits behind the web proxy (P1-12, ADR 0025)

The browser never calls the API directly: `apps/web` forwards a fixed list of requests (`apps/web/README.md`), so every request reaches the API from the web server's address and `req.ip` alone would put all visitors in one bucket. `TRUST_PROXY` cannot fix that safely, because the web server sits behind whatever front the hosting platform has and a visitor can write any `X-Forwarded-For` it wants.

So the proxy sends two headers (names in `@partnersync/contracts`, `proxy.ts`):

- `x-ps-proxy-secret`: `PROXY_SHARED_SECRET`, the same value in the API and the web server environments;
- `x-ps-client-ip`: the visitor's address, from the proxy's own configured source (`CLIENT_IP_SOURCE`), never from a header the visitor wrote.

`visitorAddress` (`src/rate-limit.ts`) returns `x-ps-client-ip` only when the API has a `PROXY_SHARED_SECRET`, the request carries `x-ps-proxy-secret`, the two compare equal in constant time (SHA-256 of both, `timingSafeEqual`) and the address is one valid IPv4 or IPv6 address (at most 45 characters, one value). In every other case it returns Express's `req.ip`, exactly as before: a visitor who sends `x-ps-client-ip` straight to the API, with no secret or a wrong one, gets no allowance of its own. `TRUST_PROXY` is unchanged and still decides `req.ip`. Every limiter takes the secret as a required argument (`enforceRateLimit(limiter, req, config.proxySecret)`), so a new limiter cannot forget it: the five auth endpoints (`auth/mount.ts`) and every named route limit (`routes/declare.ts`: invitation preview and accept, reset-link create and use) go through it. Neither header is logged, echoed, or put in an error. Tests: `src/rate-limit.test.ts`, `src/auth/mount.test.ts`, `src/config.test.ts` and, with the real Better Auth, `src/auth/auth.http.db.test.ts`.

Limits that remain: the secret proves the request came from something that knows it, not that the address is right: whoever holds the secret (the web server) can name any address. Counts are still in memory per process.

## Tests

- `pnpm --filter @partnersync/api test`: unit tests, no database. They include the route coverage test (`src/routes/coverage.test.ts`), which walks the routes Express registered and fails when one is not declared, an `org` route has no permission, or a route has no explicit marking, and the log scan (`src/log-scan.test.ts`).
  P1-06 adds: `auth/create-auth.test.ts` (every ADR 0004 condition read off the options object), `auth/endpoints.test.ts` (the endpoint allowlist against the installed library), `auth/mount.test.ts` (rate limit, CSRF, body rules and failure log with a fake Better Auth), `auth/session-resolver.test.ts`, `auth/bootstrap-scope.test.ts`, `start.test.ts` (the application refuses to start with production and open sign-up, a short secret and so on) and `bootstrap.test.ts` (input handling).
- `pnpm test:db`: `src/membership.db.test.ts` runs the default membership resolver against the local Postgres, direct and through PgBouncer. It uses the throwaway-database fixture of `packages/db`. P1-06 adds, all with the real Better Auth against a migrated throwaway database: `auth/auth.http.db.test.ts` (sign-up, sign-in with cookie and bearer, get-session, sign-out, revocation, expired and sliding sessions, wrong password, CSRF, password change, reset tokens, the blocked `GET /reset-password/:token` with a valid token, rate limits; direct and through the pooler), `auth/signup-gate.db.test.ts` (invitation mode: valid, missing, wrong, expired, revoked, used and mismatching invitations, fail-closed), `auth/schema.db.test.ts` (the committed SQL equals the CLI output) and `bootstrap.db.test.ts` (the bootstrap script, and HTTP cannot open the gate). P1-10 adds `audit/audit-log.db.test.ts` (the endpoint for all four roles, a non-member and a signed-out caller, two organisations, pagination, tampered cursors, rollback of the change when the audit row fails, append-only through the API's database handle; direct and through the pooler) and the unit tests `audit/write.test.ts` and `audit/read.test.ts`.

## Isolation suite (P1-11)

Two organisations with overlapping data (same name, same invited email and role, a person in both, equal timestamps), every route and every tenant table, as the phase exit test. It extends the tests above and does not repeat them: the per-role matrices stay in `members/`, `invitations/`, `reset-links/` and `audit/`, and the single cases of the wrapper stay in `packages/db`. Each file says which existing tests it relies on.

| What                                                                         | Where                                                                                                                          | Run by                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| Every route, with the other organisation's ids, direct and through PgBouncer | `src/isolation/routes.db.test.ts`, registry in `src/test-support/isolation/cases-data.ts`, two-organisation data in `world.ts` | `pnpm test:db`               |
| Meta-test: every route has a case and every case has a route                 | `src/isolation/route-meta.test.ts` (no database)                                                                               | `pnpm test` and `pnpm check` |
| Hundreds of alternating requests on a pool of ONE connection                 | `src/isolation/pool-reuse.db.test.ts`                                                                                          | `pnpm test:db`               |
| Bearer tokens on organisation routes: issue, extend, expire, revoke          | `src/isolation/bearer.db.test.ts`                                                                                              | `pnpm test:db`               |
| No handler sets database session state                                       | `src/isolation/no-session-state.test.ts`                                                                                       | `pnpm test`                  |
| Every table, and every function of `ps_identity`, as the app role            | `packages/db/src/isolation.db.test.ts`, registry in `packages/db/src/test-support/isolation-cases.ts`                          | `pnpm test:db`               |
| The same alternation at the wrapper level                                    | `packages/db/src/pool-reuse.db.test.ts`                                                                                        | `pnpm test:db`               |

**Adding a route.** Declare it (`defineRoute`, `routes/index.ts`), then add ONE entry to `CASES` in `src/test-support/isolation/cases-data.ts`, keyed `"METHOD /path"` as declared. Until you do, `route-meta.test.ts` fails with `GET /v1/foo: no isolation case`. The meta-test reads the routes from four places (the declarations, what Express registered, the served `/v1/openapi.json` and the Better Auth allowlist), so a route that is registered but not declared fails too, and an entry for a route that was removed fails. Pick the kind:

- `org` (every route that reads the `X-Organization-Id` header): give `request(target)` (the HTTP request; `target` is the id it acts on), `okStatus`, and for a route with an id in its path `target(world, "A" | "B")` and `unknown()`; for a read also `listed(body)` and `expected(tools, "A" | "B")`; for a person-in-both case `twin: { status }`. The generic runner then checks, for you: a non-member gets the same 404 as for an unknown organisation, the other organisation's id gets the same 404 as an id that exists nowhere, a read shows exactly its own ids, a person in both organisations is changed in the header's organisation only, the control request works and the other organisation is untouched, and after every refusal the whole database is byte-for-byte what it was. A route with an id that is not an `org` case fails the meta-test.
- `custom`: a route that is not organisation-scoped but reaches tenant data (the list of my organisations, accepting an invitation): write its `run(tools)`.
- `public`: a public route that holds no tenant data (the runner checks that no string of either organisation appears).
- `covered`: already proven by an existing test. Name the file and a title; the meta-test fails when the file or the title is gone, so the claim cannot go stale. A reason is required. An `org` route cannot be `covered`.

**Adding a table.** Add one entry to `TABLE_CASES` in `packages/db/src/test-support/isolation-cases.ts` (in foreign-key order): `table`, `orgColumn`, `seed` (rows for BOTH organisations that overlap) and, if the app role may INSERT, `insert(orgId)`. `isolation.db.test.ts` reads every table from the database catalogue and fails naming the table that is neither in the registry nor allowlisted in `rls-allowlist.json` (with a reason). The generic probes then run by themselves and read what the app role may do from the catalogue: under A a SELECT of B's rows returns nothing, UPDATE and DELETE touch nothing of B's, INSERT with B's organisation id and a change of the organisation column are refused (42501), with no organisation set (or an empty one) every table returns no rows, a privilege the role lacks is asserted as 42501, and a hash of every table before and after proves nothing changed. A new `ps_identity` function must have a `describe("name"` in `identity-functions.db.test.ts` (checked by name).

Negative tests show that every check can fail: a temporary route and a bare Express route, a stale case, a `covered` claim with a missing file, a scratch table with no case, a scratch table whose policy lets everyone read, and (done by hand while building, not committed) a membership check that lets a non-member in, and an `app.org_id` set for the session instead of the transaction.

Limits: the suite proves what the API and the database do with these data and these callers on the local PostgreSQL and PgBouncer; the hosted poolers are P1-13. Equal timestamps are tested for reads and cursors, not for every write ordering. The tokens and passwords are made up at run time.

## Sources checked (2026-12-30)

Better Auth (1.7.32, read on 2026-12-30): Express integration and `toNodeHandler` (https://www.better-auth.com/docs/integrations/express: mount before body parsing, `/api/auth/*splat` for Express 5), options (https://www.better-auth.com/docs/reference/options), bearer plugin and `requireSignature` (https://www.better-auth.com/docs/plugins/bearer), sessions (https://www.better-auth.com/docs/concepts/session-management), hooks (https://www.better-auth.com/docs/concepts/hooks), database hooks (https://www.better-auth.com/docs/concepts/database), non-default schema (https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema). Every option name used was also checked against the installed type file `@better-auth/core/dist/types/init-options.d.mts`. The option names `advanced.ipAddress.disableIpTracking`, `ipAddressHeaders`, `useSecureCookies`, `defaultCookieAttributes`, `disableCSRFCheck`, `disabledPaths`, `backgroundTasks`, `revokeSessionsOnPasswordReset`, `verification.storeIdentifier`, `session.updateAge`, `schemaName` and `requireSignature` were each found on the docs pages above (searched in the fetched pages on 2026-12-30); behaviour was checked by tests, not taken from the docs (for example, sessions are stored with an empty `ipAddress`). Unverified: that Better Auth's origin and CSRF checks switch themselves off when `NODE_ENV=test` is documented anywhere; it is read from the installed source (`context/create-context.mjs`, `skipOriginCheck`) and the options are therefore set explicitly.

Express 5 error handling (rejected promises reach the error handler) and migration notes: https://expressjs.com/en/guide/error-handling.html, https://expressjs.com/en/guide/migrating-5.html. Express `trust proxy`: https://expressjs.com/en/guide/behind-proxies.html. Zod 4 JSON Schema conversion: https://zod.dev/json-schema. OpenAPI 3.1 and JSON Schema 2020-12: https://spec.openapis.org/oas/v3.1.0#schema-object. The route coverage test reads Express router internals (`app.router.stack`, `layer.route`, `layer.rawPath`, `layer.slash`) that are not a documented API: self-tests fail if an upgrade changes them.
