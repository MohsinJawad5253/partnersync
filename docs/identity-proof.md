# Identity proof on the hosted project (P1-13)

You run this yourself, in a normal Terminal window, not inside Claude Code. Claude never sees the hosted values. The proof prints no URL, password, host, project reference, token, cookie or email address; you paste only its output. It is the Phase 1 sibling of `docs/supabase-proof.md` and uses the same method: a secrets file outside the repository, agent sessions closed, the whole file deleted after a pass.

Built in P1-13, rehearsed on the local twin (see "Local rehearsal") and **run by the owner on Supabase on commit d588f21: `ALL PASSED`, 97 checks, run `8e684a7e`, Postgres 17.12, through the session pooler and the transaction pooler** (result reported on 2027-01-01; see "What the hosted run settled").

## What it proves

It runs the committed migrations on the hosted project as its admin role, then checks the identity layer of Phase 1 through BOTH pooler modes of the shared pooler (session mode on port 5432, transaction mode on port 6543):

1. The admin role is not a superuser (the same limits as the hosted `postgres`), Postgres is major version 17, and the committed migrations apply, and a second run applies nothing.
2. The three roles are as strong as intended and no stronger: `partnersync_app` and `partnersync_auth` can log in and have no superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION; `partnersync_definer` cannot log in. Every identity table is owned by the admin role. The six `ps_identity` functions are SECURITY DEFINER and owned by the definer; the app role may execute five of them and may NOT execute `create_organization` (SQLSTATE 42501); the auth role may execute none. `audit_log` is append-only (no grant of UPDATE, DELETE or TRUNCATE to anyone, both triggers present). The two checks CI runs against a fresh database (row-level security enabled, forced and with a policy on every table; the function inventory) run against the hosted project too.
3. The Supabase Data API roles `anon` and `authenticated` have no privilege on any identity schema or table.
4. The app role, through each pooler, using the product's own database wrapper with a pool of ONE connection (so every call reuses the same connection): logs in, is not a superuser, sees only its own organisation through `withOrg`, 30 switches between organisation A, B and none (with failed transactions in between) never leak, cannot read, change or delete the other organisation's rows, cannot insert a row for it (42501), leaves no `app.org_id` set after a transaction or after a rolled-back one, cannot use a named prepared statement, can call the SECURITY DEFINER functions for its own organisation only, cannot read any Better Auth table, cannot update, delete or truncate the audit log.
5. The auth role, through each pooler: logs in, reads its own tables, and is refused (42501) on everything of the identity data.
6. The whole invitation path through the real API application (the same Express app, Better Auth configuration and routes as production, run inside the proof and called over a local port), with the database behind it reached through that pooler: the owner's bootstrap script creates two Admins and two organisations; sign-in works with a bearer token and a cookie; a wrong password and a tampered token are refused; an Admin invites a person; sign-up without the invitation is refused and with it works; accept works and another person's accept is refused; each organisation sees only its own members, audit rows and invitations; one Admin cannot change or remove the other organisation's Admin (404); a role change shows on the member's very next request; removing the last Admin is refused (409); removal is followed by 404; after sign-out the old bearer token is refused.

It does not re-prove what Phase 0 proved (pg-boss, buckets) and does not use Supabase Storage, Auth or the Data API.

## What it creates, and the refusal rule

Everything it creates is made up: organisations `identity-proof-<run>-<mode>-a` and `-b`, people `<run>-<mode>-a@example.test`, `-b` and `-invitee`, random passwords and tokens made at run time. `<run>` is a random 8-digit hexadecimal run id. A small ledger table `identity_proof.runs` (run ids only, created and owned by the admin role, no grant to anyone) records the run id BEFORE the run creates anything.

**The refusal rule.** Before it changes anything, the proof reads the project (the admin reads organisations through the definer role, which the migrations let it assume, and reads the Better Auth tables as their owner). It refuses to run, and refuses to clean up, with exit code 3 and the words `REFUSED: ...`, when it finds:

- an organisation whose name is not `identity-proof-<run>-...` with a run id in the ledger;
- a person whose email is not `<run>-...@example.test` with a run id in the ledger;
- any row in `ps_auth.verification` (this proof never leaves one);
- a table in a `ps_*` schema that the proof does not know (a later migration added it, so it may hold real rows).

Everything that hangs from an organisation (memberships, invitations, reset links, audit rows) carries the organisation id with a foreign key, so when every organisation is accounted for, so is all of it. The message gives counts and table names, never a name or an email. Nothing is changed when it refuses. What to do: do not run this proof on a project that holds real data; create a separate free project for it (or use the one from Phase 0 before any real data goes in). If you are sure the project holds only made-up data you created by hand, delete that data yourself and run again.

Made-up data from earlier runs of this proof (even failed ones) is recognised and does not stop a run.

## The secrets file

One file, outside the repository, readable only by you. The proof refuses a file that is inside the repository (after following links), named `.env`, a directory or something that is not a regular file once links are followed (a link to a regular file outside the repository is accepted), owned by another user, or readable or writable by group or others.

```
SUPABASE_ADMIN_DATABASE_URL=postgresql://postgres.PROJECT_REF:ADMIN_PASSWORD@HOST:5432/postgres
SUPABASE_APP_DATABASE_URL_SESSION=postgresql://partnersync_app.PROJECT_REF:APP_PASSWORD@HOST:5432/postgres
SUPABASE_APP_DATABASE_URL_TRANSACTION=postgresql://partnersync_app.PROJECT_REF:APP_PASSWORD@HOST:6543/postgres
SUPABASE_AUTH_DATABASE_URL_SESSION=postgresql://partnersync_auth.PROJECT_REF:AUTH_PASSWORD@HOST:5432/postgres
SUPABASE_AUTH_DATABASE_URL_TRANSACTION=postgresql://partnersync_auth.PROJECT_REF:AUTH_PASSWORD@HOST:6543/postgres
```

The five key names are exactly these, one per line, no quotes, no spaces around `=`. Lines starting with `#` are ignored. Rules (the shape check below enforces them and prints key names only):

- `HOST`, `PROJECT_REF` and the database name are the same in all five lines. `HOST` is the shared pooler host of the project's Connect panel. Do not use "Direct connection" (IPv6 only on the Free plan).
- Port 5432 is the **session** pooler, 6543 the **transaction** pooler. The three session lines use one host and port, the two transaction lines another port of the same host.
- `ADMIN_PASSWORD` is the project's database password (the `postgres` user), the same one as in the Phase 0 file.
- `APP_PASSWORD` is the password of `partnersync_app` that you chose in Phase 0 (`openssl rand -hex 24`): reuse it. The role already exists on the project from Phase 0.
- `AUTH_PASSWORD` is NEW: make one with `openssl rand -hex 24`. It must differ from the other two. It is the password the proof gives the role `partnersync_auth`, which the migrations create without a password.
- Every password has at least 16 characters. URL-safe characters (the output of `openssl rand -hex 24`) need no escaping.
- The Better Auth secret is not in the file: the proof makes a random one in memory for each run and never stores it.

The old Phase 0 keys (`SUPABASE_URL`, `SUPABASE_ANON_KEY`) are not used and are ignored.

### How the hosted passwords are set

The migrations create the roles WITHOUT a password (`packages/db/migrations/0001_roles_and_schemas.sql`). The admin `postgres` role of Supabase has CREATEROLE, and a role it created is one it may alter (PostgreSQL 16 and later, ADMIN option on roles it creates; the same rule the Phase 0 proof relied on). So after the migrations the proof tries to log in as each product role; ONLY when the login is refused (not for a network problem) does it run `ALTER ROLE ... PASSWORD` as the admin, using the password in your file, and then retries the login up to 8 times, 5 seconds apart (in Phase 0 the shared pooler once needed a moment to learn a re-set password). A role whose login already works is left alone. It never alters `postgres`, `anon`, `authenticated`, `service_role` or any `supabase_*` role: the URLs must name `partnersync_app` and `partnersync_auth` or the shape check stops it.

## Steps

1. **Close every Claude Code session** (the main session and any agent session, in every Terminal window), as in the Phase 0 proof. Do steps 2 to 8 only in that state, in a Terminal where no agent runs. Paste output into a Claude Code session only after step 8 (a failed run is the exception: stop, keep the output, delete the file, then send it).
2. **Make the secrets file** (nothing leaves your Mac):
   - `mkdir -m 700 ~/partnersync-secrets` (skip if it exists)
   - Open the file in an editor, for example `nano ~/partnersync-secrets/identity.env`, write the five lines above with your values, save, then `chmod 600 ~/partnersync-secrets/identity.env`.
3. **Build the repository** (once, in the repository folder): `cd ~/Developer/PartnerSync && source scripts/dev-env.sh && pnpm install --frozen-lockfile && pnpm build`.
4. **Check the file's shape and permissions** (reads no database, prints key names only):
   `node tools/identity-proof/run.mjs supabase --secrets-file ~/partnersync-secrets/identity.env --check-file`
   It must end with `FILE OK`. Otherwise it names the key that is missing or wrong (never a value). Fix and run it again.
5. **Run the proof:**
   `node tools/identity-proof/run.mjs supabase --secrets-file ~/partnersync-secrets/identity.env --cleanup`
   It takes a few minutes. `--cleanup` removes what can be removed at the end (see "Cleanup" below).
6. **Read the output.** It must end with `ALL PASSED (n checks, target=supabase)`. The lines starting `INFO` are notes, not failures. Check that nothing in the output looks like a URL, a password, a project reference, a host, a token or an email: the proof redacts them, but you are the last check. Exit code 0 means all passed (`echo $?` right after).
7. **If anything fails, stop and send the output** (see "If it does not pass").
8. **After a pass, delete the whole secrets file:** `rm ~/partnersync-secrets/identity.env` (and the folder if it is empty). Keep the three passwords in your password manager; the URLs can be rebuilt from them. Only then start a Claude Code session again and paste the output.

## Reading the output

Each check is one line, `PASS` or `FAIL`, with a short detail that is only a count, a status code or a status word. Lines in square brackets say which pooler mode: `[session pooler]` or `[transaction pooler]`. The last line is `ALL PASSED (n checks, target=supabase)`, or `k FAILED (...)`, or `RUN STOPPED BY AN ERROR (...)` when an error ended the run early (then the run is not a pass, even if every check before it passed). Exit codes: 0 passed; 1 a check failed or the run broke; 2 bad command line, secrets file or unreachable service; 3 refused because of data it did not create.

## Cleanup, and what stays behind

Run with `--cleanup` and the proof removes, for every run in its ledger that is not cleaned yet (including earlier failed ones): the memberships of its organisations (deleted as the app role, through row-level security, like the product does) and its made-up people (the Better Auth rows `user`, `account`, `session`, deleted as the owner of those tables). `--cleanup-only` does only that, without migrations or checks (use it after a failed run).

**What stays, and why:** the organisations, their invitations and their audit rows (a few dozen small rows per run, all carrying the run id). `audit_log` is append-only for every role including the owner: no role holds UPDATE, DELETE or TRUNCATE on it (migration 0005, SQLSTATE 42501), and organisations and invitations are tied to it by foreign keys that restrict deletes. The only ways to remove those rows would be to switch the append-only protection off (disable the triggers and grant the owner a privilege back), which is exactly the power the migrations take away, or to drop a schema. I chose NOT to give the proof that power: a proof of the identity layer should not weaken it, even temporarily and on made-up data, and a failure half-way through could leave the protection off. The cost is a few kilobytes of marked, harmless rows per run. They are recognised by the next run, so they never block it. To wipe them completely, delete the Supabase project (it is a free test project) or, if you want to keep it, drop and recreate the schemas yourself in the SQL editor as `postgres` (this is yours to do by hand, not part of the proof): `drop schema ps_app, ps_auth, ps_identity, ps_meta, identity_proof cascade;` followed by running the proof again, which recreates them (that statement was not tested here).

After cleanup the proof checks that no marked person and no marked membership remains (`cleanup of run ... leaves no made-up person and no membership`).

## If it does not pass

Stop, keep the whole output, delete the secrets file, then send the output to Claude. Do not change settings first. Known situations:

- **`REFUSED: ...` (exit 3).** See "The refusal rule". Nothing was changed.
- **A login fails with `28P01` (password authentication failed) right after the `INFO ... its password was set` line.** The shared pooler may need a moment. The proof already retries 8 times. If it still fails, run it again once (this is what worked in Phase 0; not a verified remedy). If it fails again, send the output.
- **`ECONNREFUSED`, a timeout or `ENOTFOUND` with `<redacted>` in place of the host.** The pooler host or port in the file is wrong or your network blocks it. Use `--check-file` and compare with the Connect panel.
- **`FAIL` lines.** Send the output. The Data API roles check passed on the one hosted project it has run on; a FAIL about it or about the inventory would mean a hosted default differs from what that project had.
- **`RUN STOPPED BY AN ERROR`.** The proof hit an unexpected error. The run left made-up data behind (recognised, harmless). Send the output; later `--cleanup-only` removes the people and memberships.

## Local rehearsal

The proof has a `local` target that runs end to end on the local twin with a stand-in for hosted Supabase. The builder ran it; you or the main session can repeat it.

What it makes (all with a throwaway prefix, default `idrh`, nothing hosted): a role `idrh_admin` that is NOT a superuser (LOGIN, CREATEROLE, no CREATEDB, no BYPASSRLS), the stand-in for Supabase's `postgres`, which owns the new empty database `idrh_proof`; two NOLOGIN roles `idrh_anon` and `idrh_authenticated` as stand-ins for the Data API roles. The product roles `idrh_app`, `idrh_auth`, `idrh_definer` are created by the migrations themselves and get their passwords from the proof, exactly as on a new hosted project. The admin connects directly (as hosted Supabase's admin would through the session pooler); the app and auth roles connect through the pooler ports. The local superuser (`LOCAL_ADMIN_DATABASE_URL`, default the dev value in `tools/db-dev/setup.mjs`, refused if it is not this machine) is used only to create and drop that throwaway project.

**What must be running:**

- Postgres and the PgBouncer in TRANSACTION mode from `docker-compose.yml` (ports 54322 and 6432; `docker compose up -d`, then `node tools/db-dev/setup.mjs` once).
- A second PgBouncer in SESSION mode on port 6433: `docker compose -f docker-compose.yml -f tools/identity-proof/pgbouncer-session.compose.yml up -d pgbouncer-session`. Without it the proof says so (`INFO ... session mode was NOT separately exercised`) and uses the direct connection for session mode. Stop it with `docker compose -f docker-compose.yml -f tools/identity-proof/pgbouncer-session.compose.yml rm -sf pgbouncer-session`.
- Built packages: `source scripts/dev-env.sh && pnpm install --frozen-lockfile && pnpm build`.

Environment (all optional): `LOCAL_ADMIN_DATABASE_URL` (superuser, local), `LOCAL_POOLER_PORT` (transaction, default 6432), `LOCAL_SESSION_POOLER_PORT` (session, default 6433; if you set it and nothing listens there, the run stops), `IDENTITY_PROOF_LOCAL_PREFIX` (default `idrh`).

**The rehearsal, step by step** (each command; the expected result in brackets):

```
node tools/identity-proof/run.mjs local --reset                       # [drops the throwaway project: a fresh start]
IDENTITY_PROOF_FAIL_AT=after-accept node tools/identity-proof/run.mjs local
                                                                      # [exit 1, "RUN STOPPED BY AN ERROR", data of that run remains]
node tools/identity-proof/run.mjs local --plant-stranger              # [adds one person this proof did not create]
node tools/identity-proof/run.mjs local                               # [REFUSED, exit 3, nothing changed]
node tools/identity-proof/run.mjs local --cleanup-only                # [also REFUSED, exit 3: it never touches data it does not know]
node tools/identity-proof/run.mjs local --remove-stranger             # [removes only the planted person]
node tools/identity-proof/run.mjs local                               # [recovers: the failed run's data is recognised; ALL PASSED]
node tools/identity-proof/run.mjs local --cleanup-only                # [removes the people and memberships of every earlier run, nothing else]
node tools/identity-proof/run.mjs local --cleanup                     # [clean rerun: ALL PASSED, then cleanup]
node tools/identity-proof/run.mjs local --reset                       # [drops everything again]
```

`IDENTITY_PROOF_FAIL_AT` takes one of `after-ledger`, `after-migrations`, `after-bootstrap`, `after-invite`, `after-accept`, `after-removal`. Only the `local` target honours it; the hosted target ignores it (and says so).

A `*.db.test.ts` version of the rehearsal is not part of `pnpm test:db`: the proof starts the built API (`apps/api/dist`) and the CI database job does not build that package, and it needs the second PgBouncer for a full session-mode check. The pure parts (file parsing and permissions, the refusal rule, markers, redaction of every printed line, the command line) have unit tests that run in `pnpm check` (`tools/identity-proof/*.test.mjs`, run through `pnpm test`), without Docker or a database.

## What the hosted run settled (owner's run on d588f21, reported 2027-01-01)

One run on one free Supabase project (Postgres 17.12), run id `8e684a7e`, `ALL PASSED`, 97 checks, cleanup left 0 made-up people and 0 memberships. What it settled, and only what it tested:

- All seven migrations applied as the non-superuser admin (`postgres`), and a second run applied nothing.
- The first login of the app role was refused with `28P01` (its Phase 0 password differed from the new one in the file) and the first login of the auth role with `XX000` (no password yet). In both cases the proof set the password from the secrets file and the login then worked, through both poolers. So a new `APP_PASSWORD` in the file is enough, and the proof handles a pooler that answers `XX000` for a role without a password.
- Every check in "What it proves" passed on the hosted project, through both poolers: the roles and their attributes, ownership, the six functions and who may execute them, the append-only `audit_log`, the two CI inventory checks, the Data API roles `anon` and `authenticated` (no privilege on the identity schemas), the app role with a pool of one connection, the auth role, and the whole invitation path through the real API application.
- The admin could assume `partnersync_definer` (the code reads organisations through it after the migrations and again at cleanup, and the run neither stopped nor refused).
- The hosted pooler accepted the connections the proof opens (at most about 12 per mode) on this project at that time.

## Still unverified

- The refusal rule against data that is already on a hosted project: this run found an empty project (no identity tables before the migrations), so the refusal was tested only on the local twin.
- A second hosted run (a rerun after a failed run) and `--cleanup-only` on the hosted project.
- The `drop schema ... cascade` statement in "Cleanup, and what stays behind" (not tested anywhere).
- Whether Supabase's defaults change later; the run reflects one project on one day.
- Before any public demo, start from a fresh Supabase project: the cleanup keeps organisations, invitations and audit rows (the owner's decision, 2027-01-01).

Reset links (the `verification` table of Better Auth) are not exercised here: a failed run could leave a hashed token row that cannot be attributed to a run, which would break the refusal rule. They are covered by the P1-09 tests on the local twin and not tested on the hosted project; a hosted check can be added later with a safe way to attribute those rows. The same goes for password change and the 7-day sliding session expiry: local tests only.

Sources: `docs/supabase-proof.md` (the Supabase connection types, read 2026-12-30), `packages/db/README.md`, `decisions/0024-identity-data-model.md`, `decisions/0025-identity-api-conventions.md`, `apps/api/README.md`, and the code under `tools/identity-proof/`.
