# @partnersync/api

The REST API (Express 5, TypeScript strict, ESM). All business logic lives here (CLAUDE.md). P1-05 is the skeleton: configuration, logger, request pipeline, route declarations, OpenAPI, CSRF, rate limiter. Better Auth is added in P1-06 and the identity routes in P1-07 to P1-09; they add routes through `defineRoute` (`src/routes/declare.ts`) and list them in `src/routes/index.ts`.

## Run it

```sh
source scripts/dev-env.sh && pnpm install
pnpm --filter @partnersync/api build
# set the variables below in your shell (or a file you load yourself), then:
pnpm --filter @partnersync/api start       # node dist/server.js
curl http://127.0.0.1:4000/v1/health       # {"status":"ok"}
curl http://127.0.0.1:4000/v1/openapi.json
```

Until P1-06 the server has no session resolver, so every `session` or `org` route answers 401.

## Configuration (`src/config.ts`)

`loadConfig(env)` is a pure function over the object it is given. A bad value stops the process with a message that names the variable and the rule and never the value. An unset variable and an empty one are the same.

| Variable             | Required | Meaning                                                                                                                                                                                                |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PS_ENV`             | yes      | `development`, `test` or `production`. No default, so a hosted instance cannot silently run as development.                                                                                            |
| `PORT`               | no       | 1 to 65535. Default 4000.                                                                                                                                                                              |
| `DATABASE_URL`       | yes      | `postgres://` URL of the app role (`partnersync_app`, never BYPASSRLS).                                                                                                                                |
| `AUTH_DATABASE_URL`  | yes      | `postgres://` URL of the auth role (`partnersync_auth`), used by Better Auth from P1-06.                                                                                                               |
| `BETTER_AUTH_SECRET` | yes      | At least 32 bytes of random text, not repetitive (for example `openssl rand -base64 48`). Never read from the database or the repository, never printed.                                               |
| `BASE_URL`           | yes      | The public origin of the API, `http(s)://host[:port]`, no path. Must be `https` in production.                                                                                                         |
| `TRUSTED_ORIGINS`    | no       | Comma-separated exact origins (`https://app.example.test`), no path, no wildcard. A cookie-authenticated request that changes data needs an `Origin` in this list. Required (not empty) in production. |
| `SIGNUP_MODE`        | no       | `open` (local development and tests) or `invitation` (hosted). Default `invitation`, so a forgotten variable never opens sign-up. `open` is refused when `PS_ENV=production`.                          |
| `TRUST_PROXY`        | no       | Number of reverse proxies in front of the API (Express `trust proxy` hop count). Default 0 = off: `X-Forwarded-For` is ignored.                                                                        |
| `LOG_LEVEL`          | no       | `debug`, `info`, `warn`, `error` or `silent`. Default `info`.                                                                                                                                          |

The API refuses to start when: `PS_ENV=production` with `SIGNUP_MODE=open`, an empty `TRUSTED_ORIGINS` or a non-https `BASE_URL`; the secret is shorter than 32 bytes or is repetitive; a URL or origin is malformed. Local placeholders are in the repository's `.env.example` (the secret is left empty on purpose: generate your own).

## Request pipeline (ADR 0025)

Every route is declared with `defineRoute({ method, path, auth, permission?, params?, query?, body?, response?, handler })`. `auth` is `public`, `session` or `org`; an `org` route must name a permission from the matrix in `@partnersync/domain`, and nothing else may.

1. Rate limit (if the route declares one), keyed by `req.ip`.
2. Session (`public` routes skip it): the injected `SessionResolver`. None: 401 `unauthenticated`. The resolver says whether the session came from a cookie or a bearer token.
3. CSRF: a POST, PUT, PATCH or DELETE authenticated by a cookie needs an `Origin` equal to one of `TRUSTED_ORIGINS`; a missing, `null` or different origin gives 403 `origin_not_allowed`. Bearer sessions are not affected. A `public` change route is checked only when the request carries a `Cookie` header (a browser may then be acting with credentials we do not know about); with no cookie there is nothing to forge.
4. `org` routes: the organisation comes only from the `X-Organization-Id` header (missing or not a UUID: 400 `invalid_organization_header`), then `ps_identity.get_membership` runs on every request with no cache (no row: 404 `not_found`, the same as an unknown route), then `can(role, action)` (no: 403 `forbidden`).
5. Params, query and body are validated with Zod (400 `validation_failed`, with no field text), after authorisation, so a non-member cannot probe schemas.
6. The handler gets a context with only the validated input, the session or the `org` context (actor, organisation, membership, role) and `withOrg(fn)`. There is no `req`, so there is nothing to read an actor or organisation from the body with. `defineRoute` also refuses an input schema with a field such as `organizationId` or `actorUserId`.
7. The response is validated against its schema (use `z.strictObject`): a field that is not listed makes the request fail with 500 instead of leaking.

Errors always have the shape `{ "error": { "code", "message", "requestId" } }` (`@partnersync/contracts`). Unknown failures are logged (scrubbed) and answered with a fixed message.

## Extension point for Better Auth (P1-06)

`createApp({ mountBeforeBody })` calls your function with the Express app after the request id, headers, request log and the blocked routes, and before `express.json()`. Better Auth's handler must be mounted there. Whatever is mounted there is not covered by the pipeline: it must be listed as an `ExternalRoute` in the coverage test and bring its own CSRF and rate limit (`rateLimitMiddleware`). `GET /v1/auth/reset-password/:token` is already answered with the generic 404 before that point (`src/routes/blocked.ts`).

## Logging (`src/logger.ts`)

JSON lines on stdout. Fields named like `authorization`, `cookie`, `token`, `password`, `secret`, `email`, `session`, `databaseUrl` are replaced by `[redacted]`; strings are scrubbed for email-like text, `Bearer` values, credentials in URLs and runs of 24 or more token characters (UUIDs are kept). Bodies and query strings are never logged. A request is logged as method, route **pattern** (never the raw path, because some paths carry a token), status, duration and request id.

## Rate limiter (`src/rate-limit.ts`)

`createRateLimiter({ limit, windowMs })`: fixed window, in memory, bounded (`maxKeys`, default 10 000: expired windows go first, then the oldest keys). The key is the address Express reports (`req.ip`): with `trust proxy` off that is the socket address, so a forged `X-Forwarded-For` changes nothing; with `TRUST_PROXY=N` it is the address N hops from the front, read from the right of `X-Forwarded-For` (https://expressjs.com/en/guide/behind-proxies.html, checked 2026-12-30). IPv6 addresses are keyed by their /64. Limits are per process: with several instances the real limit is higher (ADR 0025).

## Tests

- `pnpm --filter @partnersync/api test`: unit tests, no database. They include the route coverage test (`src/routes/coverage.test.ts`), which walks the routes Express registered and fails when one is not declared, an `org` route has no permission, or a route has no explicit marking, and the log scan (`src/log-scan.test.ts`).
- `pnpm test:db`: `src/membership.db.test.ts` runs the default membership resolver against the local Postgres, direct and through PgBouncer. It uses the throwaway-database fixture of `packages/db`.

## Sources checked (2026-12-30)

Express 5 error handling (rejected promises reach the error handler) and migration notes: https://expressjs.com/en/guide/error-handling.html, https://expressjs.com/en/guide/migrating-5.html. Express `trust proxy`: https://expressjs.com/en/guide/behind-proxies.html. Zod 4 JSON Schema conversion: https://zod.dev/json-schema. OpenAPI 3.1 and JSON Schema 2020-12: https://spec.openapis.org/oas/v3.1.0#schema-object. The route coverage test reads Express router internals (`app.router.stack`, `layer.route`, `layer.rawPath`, `layer.slash`) that are not a documented API: self-tests fail if an upgrade changes them.
