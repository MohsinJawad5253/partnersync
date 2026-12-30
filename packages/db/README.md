# @partnersync/db

The only package that imports `pg`. It holds the database wrapper (`createDb`: `query`, `transaction`, `withOrg`) and the SQL migrations (ADR 0003, ADR 0009). An ESLint rule fails any other `pg` import in `apps/` and `packages/`.

## Rules

- No named prepared statements. `query(text, values?)` takes a string and an array and throws on anything else. Named statements fail on a transaction pooler such as Supabase's, and on the local PgBouncer twin. An ESLint rule bans `.prepare()` calls.
- No session state: no `SET`, no advisory locks for the app, no `LISTEN`. The organisation is set with `set_config('app.org_id', $1, true)` inside the transaction by `withOrg`, and it must be a UUID.
- Migrations run on a direct (session) connection, never through the pooler. They run as a non-superuser with CREATEROLE (the Supabase `postgres` role), never as the app role.
- Migration files are `migrations/NNNN_name.sql`. Role names are placeholders `{{app_role}}`, `{{auth_role}}`, `{{definer_role}}`. Never edit a migration that has been applied: add a new one. The checksum is of the file text before substitution.
- No passwords, URLs or secrets in a migration. Passwords for login roles are set outside the migrations.

- `createAuthDatabase({ connectionString, max? })` (`src/auth-database.ts`, P1-06) is the pool Better Auth uses, as the auth role. Better Auth needs a Kysely dialect around a pg pool (the only way to put its tables in `ps_auth`), so this package builds the pool and the dialect and `apps/api` never imports `pg` or `kysely`. Kysely sends every query unnamed, so the pooler rules above hold; `src/auth-database.db.test.ts` runs it directly and through the PgBouncer twin (a transaction, 30 concurrent parameterised queries, a rollback, permission denied on the tenant tables). Keep its `max` at or below the pooler's pool size.

## Run it locally

```sh
source scripts/dev-env.sh && pnpm install
docker compose up -d                  # Postgres, the PgBouncer twin, S3, Mailpit
node tools/db-dev/setup.mjs           # migrator role, product roles and passwords, the pooler's login (idempotent)
pnpm --filter @partnersync/db build
LOCAL_MIGRATOR_DATABASE_URL=postgres://partnersync_migrator:migrator-dev-only@127.0.0.1:54322/partnersync \
  node packages/db/dist/cli.js        # prints the applied and skipped files, never the URL; run it twice
pnpm test:db                          # database tests: migrations, identity schema and functions, introspection, pooler
node tools/db-dev/local-grants.mjs    # local development only, after the migrations: see "Identity schema" below
```

`tools/db-dev/setup.mjs` and `tools/db-dev/local-grants.mjs` read `LOCAL_ADMIN_DATABASE_URL` (a superuser, local only) and refuses a host that is not this machine. All passwords it sets are throwaway development values.

## Identity schema (P1-03, ADR 0024)

Migrations `0002` to `0005` hold the Better Auth tables (`ps_auth`), the identity tables with row-level security (`ps_app`), the `ps_identity` functions and, in `0005`, two tighter grants: nobody (not even the owner) holds UPDATE, DELETE or TRUNCATE on `audit_log`, so an attempt fails with SQLSTATE 42501, and the definer may update only `accepted_at` and `accepted_by_user_id` on `invitations`. Every function is `SECURITY DEFINER`, owned by `partnersync_definer`, has a fixed `search_path` and no PUBLIC execute. The full list, with inputs, results, who may execute each one and the tables it touches, is in `decisions/0024-identity-data-model.md`:

Migration `0006_member_grants.sql` (P1-07, ADR 0025) adds, for the app role only and always with a row policy limited to the organisation of the transaction: `UPDATE (role)` and `DELETE` on `memberships`, `UPDATE (revoked_at)` on `invitations`, and it changes the foreign key `reset_links_membership_fk` to `ON DELETE CASCADE` (the history is kept in the audit log). No function is added.

Migration `0007_reset_link_grants.sql` (P1-09, ADR 0025) adds the column `reset_links.token_hash bytea not null` (32 bytes, unique; the table was empty everywhere because no code could write to it before) and gives the app role `INSERT` and `UPDATE (used_at, cancelled_at)` on `reset_links`, each with a row policy limited to the organisation of the transaction. There is no `DELETE` (rows go only with the membership, 0006). No function is added.

- `list_my_memberships(user)`, `get_membership(user, organization)`, `list_org_members(user, organization)`, `preview_invitation(token_hash)`, `accept_invitation(token_hash, user)`: executable by the app role.
- `create_organization(user, name)`: executable by the migration role only (the bootstrap script). `tools/db-dev/local-grants.mjs` also grants it to the app role on a local database so that development is easy. Hosted never runs that script.

`rls-allowlist.json` lists the tables that are not tenant tables (Better Auth and the migration table, each with a reason) and the tenant root. Changing it should have the owner's review (CODEOWNERS asks for it; advisory, it does not block a merge). `src/inventory.ts` holds the checks that CI runs through `pnpm test:db`: every table has row security enabled, forced and a policy (or is listed), and every `ps_identity` function is `SECURITY DEFINER`, owned by the definer, with a fixed `search_path` and no PUBLIC execute; the definer cannot log in and has no table-level privilege in `ps_auth`; the app role has no privilege there at all.

## Tests

- `pnpm --filter @partnersync/db test` runs unit tests only (no Docker). `pnpm check` runs these.
- `pnpm test:db` runs `*.db.test.ts`. Each file creates a throwaway database and roles with a random prefix such as `t7k3_` and drops them at the end. The tests fail (they never skip) when Postgres or the pooler cannot be reached. Leftovers from a crashed run are removed at the start of a later run, but only those older than 15 minutes, so a run that is still going is never swept.
- The pooler tests use `LOCAL_POOLER_PORT` (default 6432). They assert exact SQLSTATE codes and prove that traffic goes through the pooler by PgBouncer's admin console (SHOW CLIENTS and SHOW POOLS) and by backend count.
