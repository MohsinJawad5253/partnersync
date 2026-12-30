# @partnersync/db

The only package that imports `pg`. It holds the database wrapper (`createDb`: `query`, `transaction`, `withOrg`) and the SQL migrations (ADR 0003, ADR 0009). An ESLint rule fails any other `pg` import in `apps/` and `packages/`.

## Rules

- No named prepared statements. `query(text, values?)` takes a string and an array and throws on anything else. Named statements fail on a transaction pooler such as Supabase's, and on the local PgBouncer twin. An ESLint rule bans `.prepare()` calls.
- No session state: no `SET`, no advisory locks for the app, no `LISTEN`. The organisation is set with `set_config('app.org_id', $1, true)` inside the transaction by `withOrg`, and it must be a UUID.
- Migrations run on a direct (session) connection, never through the pooler. They run as a non-superuser with CREATEROLE (the Supabase `postgres` role), never as the app role.
- Migration files are `migrations/NNNN_name.sql`. Role names are placeholders `{{app_role}}`, `{{auth_role}}`, `{{definer_role}}`. Never edit a migration that has been applied: add a new one. The checksum is of the file text before substitution.
- No passwords, URLs or secrets in a migration. Passwords for login roles are set outside the migrations.

## Run it locally

```sh
source scripts/dev-env.sh && pnpm install
docker compose up -d                  # Postgres, the PgBouncer twin, S3, Mailpit
node tools/db-dev/setup.mjs           # migrator role, product roles and passwords, the pooler's login (idempotent)
pnpm --filter @partnersync/db build
LOCAL_MIGRATOR_DATABASE_URL=postgres://partnersync_migrator:migrator-dev-only@127.0.0.1:54322/partnersync \
  node packages/db/dist/cli.js        # prints the applied and skipped files, never the URL; run it twice
pnpm test:db                          # database tests: migrations, ownership, wrapper, pooler
```

`tools/db-dev/setup.mjs` reads `LOCAL_ADMIN_DATABASE_URL` (a superuser, local only) and refuses a host that is not this machine. All passwords it sets are throwaway development values.

## Tests

- `pnpm --filter @partnersync/db test` runs unit tests only (no Docker). `pnpm check` runs these.
- `pnpm test:db` runs `*.db.test.ts`. Each file creates a throwaway database and roles with a random prefix such as `t7k3_` and drops them at the end. The tests fail (they never skip) when Postgres or the pooler cannot be reached. Leftovers from a crashed run are removed at the start of the next one.
- The pooler tests use `LOCAL_POOLER_PORT` (default 6432). They assert exact SQLSTATE codes and prove that traffic goes through the pooler by PgBouncer's admin console (SHOW CLIENTS and SHOW POOLS) and by backend count.
