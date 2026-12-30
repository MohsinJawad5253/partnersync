# Spike P1-01: Better Auth under a non-owner role, through PgBouncer

THROWAWAY CODE. It exists to prove or disprove ADR 0004 (task P1-01). It is outside the pnpm workspace and is never imported from `apps/` or `packages/`. Nothing here is a design to copy; the findings in `FINDINGS.md` are what carries forward. Local throwaway values only (the passwords in `config.mjs` are development values, not secrets). No real data: users are `userN@example.test`.

## What it needs

- Node 24 and pnpm (`source scripts/dev-env.sh` from the repo root).
- Local Postgres 17 from `docker compose up -d` on `127.0.0.1:54322` with the superuser URL in `config.mjs` (used only to create and drop the database `spike_auth` and four roles).
- PgBouncer 1.26.2 on `127.0.0.1:6432`, transaction mode, `max_prepared_statements = 0` (so a named prepared statement would fail). Image `edoburu/pgbouncer`, pinned by digest, multi-arch (linux/arm64 and linux/amd64, checked with `docker buildx imagetools inspect`):

```sh
docker run -d --name ps-spike-pgbouncer --network partnersync_default -p 127.0.0.1:6432:5432 \
  -e DATABASE_URL='postgres://pgbouncer_auth:pgb-auth-dev-only@postgres:5432/spike_auth' \
  -e AUTH_TYPE=scram-sha-256 -e AUTH_USER=pgbouncer_auth \
  -e AUTH_QUERY='SELECT usename, passwd FROM public.pgbouncer_get_auth($1)' \
  -e POOL_MODE=transaction -e MAX_PREPARED_STATEMENTS=0 \
  -e DEFAULT_POOL_SIZE=5 -e MAX_CLIENT_CONN=50 \
  edoburu/pgbouncer@sha256:60da975e9d47dd4785df5f855ee803dd54a185cc9509a6c81497b18756cabc08
```

The container joins the Compose network `partnersync_default` and reaches Postgres by its service name `postgres` on port 5432. `host.docker.internal` does not work here: inside the container it resolves only to an IPv6 address and PgBouncer prints `server DNS lookup failed` (found during the first run, see `FINDINGS.md`).

## Run

```sh
cd spikes/auth-rls
pnpm install --ignore-workspace      # own lockfile, exact pinned versions
node run.mjs                         # recreates database spike_auth, runs everything, prints PASS or FAIL per item 1 to 6
node run.mjs --cleanup               # drops database spike_auth and the roles it created
```

Exit code 0 only if items 1 to 6 all print PASS. The run starts from a clean state each time (it drops and recreates `spike_auth`).

`node run.mjs --regenerate` rewrites `sql/001_better_auth.generated.sql` from the CLI. Without the flag the run runs the CLI into a temp file and fails item 1 if the committed file is not identical.

`SPIKE_DIRECT=1 node run.mjs` is a development switch that skips PgBouncer. Item 6 then always prints FAIL; it never counts as a result.

## How the schema is made

The SQL is not created by Better Auth at runtime. It is the output of the Better Auth CLI, committed and reviewed:

```sh
pnpm exec auth generate --config auth.config.mjs --output sql/001_better_auth.generated.sql -y
```

`auth` is the CLI package (1.7.32, same version as `better-auth`). The older `@better-auth/cli` (1.4.21) is deprecated and pins `better-auth` 1.4.21, so it is not used. `sql/002_grants.sql` is hand-written. Both files are run by the role `spike_migrator`, which owns the schema `ps_auth` and its tables. Better Auth itself connects as `partnersync_auth`, which can only read and write rows.

## Files

| File                   | Purpose                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `run.mjs`              | the single command: setup, all six items, findings a to g, summary |
| `auth.mjs`             | Better Auth factory with options for each variant under test       |
| `auth.config.mjs`      | config the CLI `generate` command loads                            |
| `harness.mjs`          | Express 5 server per instance, HTTP helper, per-item bookkeeping   |
| `pgutil.mjs`           | pg Pool that records statement text (never parameter values)       |
| `sink.mjs`             | log collector that scans every line for tokens seen during the run |
| `db.mjs`, `config.mjs` | database and role setup and cleanup, constants                     |
| `sql/`                 | generated schema SQL and the hand-written grants                   |
