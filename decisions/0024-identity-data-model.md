# 0024 Identity data model and the narrow functions

- Status: proposed. The owner reviews the function list below before any function is written (task P1-03) and accepts the ADR with pull request A.
- Date: 2026-12-30

## Context

ADR 0009 (accepted) says that before an organisation is known there is no bypass role, only a few narrow `SECURITY DEFINER` functions, and that each one is listed when added. ADR 0004 (accepted) puts Better Auth in schema `ps_auth` under its own role. This ADR lists the Phase 1 tables, the policies and every function with its inputs, its result, who may run it and which tables it touches. ADR 0009 is not rewritten; this ADR is where its list lives. Sources read 2026-12-30: PostgreSQL 17 docs for CREATE FUNCTION (writing SECURITY DEFINER functions safely), row security, GRANT and ALTER DEFAULT PRIVILEGES.

## Options

- One function per flow with fixed inputs, owned by a non-login role without BYPASSRLS, with its own RLS policies: chosen (ADR 0009).
- A general lookup role or a function that takes arbitrary SQL or an email: rejected, it widens what a compromised API can ask.
- Letting the tenant role read `ps_auth` for emails: rejected, ADR 0004 keeps `ps_auth` closed to it.

## Decision

### Roles and schemas

- `partnersync_migrator` (non-superuser with CREATEROLE) owns all tables and runs migrations. On Supabase this is the `postgres` role.
- `partnersync_app`: the API. `partnersync_auth`: Better Auth only. `partnersync_definer`: no login, owns the functions. None has BYPASSRLS, CREATEROLE or CREATEDB. The definer has no CREATE right on any schema when a migration ends (a migration grants it for the owner change and revokes it again).
- Schemas: `ps_auth` (Better Auth tables, global, allowlisted), `ps_app` (tenant tables), `ps_identity` (the functions), `ps_meta` (migration bookkeeping, allowlisted).

### Tables (schema `ps_app`, all with FORCE ROW LEVEL SECURITY)

- `organizations(id, name, created_at, created_by_user_id)`. Tenant root, keyed by `id`.
- `memberships(id, organization_id, user_id, role, created_at)`. One role per person per organisation. Role is one of `admin`, `program_manager`, `finance`, `viewer`. `user_id` references `ps_auth."user"(id)` with ON DELETE RESTRICT.
- `invitations(id, organization_id, invited_email, role, token_hash, created_by_user_id, created_at, expires_at, revoked_at, accepted_at, accepted_by_user_id)`. Only the SHA-256 hash of the token is stored (32 bytes, unique). `invited_email` is stored lower-case.
- `reset_links(id, organization_id, membership_id, created_by_user_id, created_at, expires_at, used_at, cancelled_at)`. Metadata only, no token (task P1-09 fills in the behaviour).
- `audit_log(id, organization_id, actor_user_id, action, entity_type, entity_id, before, after, created_at)`. Append-only: UPDATE, DELETE and TRUNCATE revoked from every role, plus raising triggers (row level for UPDATE and DELETE, statement level for TRUNCATE). `actor_user_id` has no foreign key so the log outlives a user. Before and after hold non-personal fields only (ADR 0015).
- Composite keys: every tenant table has a unique `(organization_id, id)` and child tables reference it, so a row cannot point into another organisation.

### Policies

- `partnersync_app`: `organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid` (for `organizations` the column is `id`). Commands and grants are only what the API needs now: SELECT on all five tables, INSERT on `invitations` and `audit_log`. Nothing else; later tasks add what they need.
- `partnersync_definer`: policies for exactly the commands its functions use, with no organisation filter, so it can see across organisations. Grants: SELECT and INSERT on `organizations`; SELECT and INSERT on `memberships`; SELECT and UPDATE on `invitations`; INSERT on `audit_log`. In `ps_auth` it has column privileges only: `SELECT (id, email, name)` on `"user"`. It has no table-level privilege on any `ps_auth` table.
- `partnersync_auth`: SELECT, INSERT, UPDATE, DELETE on the four Better Auth tables and nothing in `ps_app`.

### Functions (schema `ps_identity`)

Every function is `SECURITY DEFINER`, owned by `partnersync_definer`, with `SET search_path = pg_catalog, pg_temp` and every object schema-qualified. `EXECUTE` is revoked from PUBLIC. None takes an email or any SQL fragment, and none writes outside the tables listed.

| Function              | Inputs                                     | Returns                                                                                                                                                                                                                                    | May execute                                                                                                                                                                                                                             | Tables it touches                                                                                                                                   |
| --------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_my_memberships` | `p_user_id text`                           | rows of `organization_id`, `organization_name`, `role` for that user only                                                                                                                                                                  | `partnersync_app`                                                                                                                                                                                                                       | read `memberships`, `organizations`                                                                                                                 |
| `get_membership`      | `p_user_id text`, `p_organization_id uuid` | zero or one row of `membership_id`, `role`                                                                                                                                                                                                 | `partnersync_app`                                                                                                                                                                                                                       | read `memberships`                                                                                                                                  |
| `list_org_members`    | `p_user_id text`, `p_organization_id uuid` | rows of `user_id`, `name`, `email`, `role`, `joined_at` for that organisation; zero rows when the caller is not a member of it                                                                                                             | `partnersync_app`                                                                                                                                                                                                                       | read `memberships`; read columns `id`, `name`, `email` of `ps_auth."user"`                                                                          |
| `preview_invitation`  | `p_token_hash bytea`                       | one row of `organization_name`, `role`, `masked_email`, `expires_at` only while the invitation is valid; zero rows for unknown, expired, revoked or used tokens                                                                            | `partnersync_app`                                                                                                                                                                                                                       | read `invitations`, `organizations`                                                                                                                 |
| `accept_invitation`   | `p_token_hash bytea`, `p_user_id text`     | one row of `status`, `organization_id`, `role`. Status is `accepted`, `already_accepted` (the same user retrying), `not_found` (unknown token hash or unknown user id), `expired`, `revoked`, `used`, `email_mismatch` or `already_member` | `partnersync_app`                                                                                                                                                                                                                       | read and update `invitations` (row lock); read column `email` of `ps_auth."user"` by `p_user_id`; read and insert `memberships`; insert `audit_log` |
| `create_organization` | `p_user_id text`, `p_name text`            | the new `organization_id`                                                                                                                                                                                                                  | `partnersync_migrator` (the bootstrap script). `partnersync_app` only in local development, granted by `tools/db-dev/local-grants.mjs` (run after the migrations, because `setup.mjs` runs before the function exists); never on hosted | insert `organizations`, `memberships` (first Admin), `audit_log`; the user must exist in `ps_auth."user"`                                           |

How `accept_invitation` reads the email: it takes no email parameter. Inside the function it runs `select lower(email) from ps_auth."user" where id = p_user_id` and compares the result with `invitations.invited_email`. It locks the invitation row with `FOR UPDATE`, so two simultaneous accepts serialise: the second sees the first one's result. `masked_email` in the preview keeps the first character and the domain (`u***@example.test`).

Not in this list because Better Auth does it as `partnersync_auth` inside `ps_auth`: credential lookup by email and session lookup. ADR 0009's "worker job pickup" belongs to Phase 2. Planned for later tasks and added to this ADR when written: member role change and removal with the last-Admin guard (P1-07), invitation revocation (P1-08), reset-link eligibility and cancellation (P1-09).

### Details settled while writing the migrations (P1-03)

These fill gaps in the list above. Two cells of the table above were corrected after the list was first committed (db591f8): `accept_invitation` also reads `memberships`, and the `create_organization` grant for local development comes from `tools/db-dev/local-grants.mjs`, not `setup.mjs`. The owner sees them with the function list.

- `accept_invitation` checks in this order and stops at the first that applies: unknown user id or unknown token hash (`not_found`), the same user already accepted it (`already_accepted`), the email does not match (`email_mismatch`), accepted by someone else (`used`), `revoked`, `expired`, the user is already a member (`already_member`), otherwise `accepted`. The email check comes before the state checks, so a person whose email does not match learns nothing about the invitation's state. `organization_id` and `role` are filled for `accepted`, `already_accepted` and `already_member` (for `already_member` the role is the existing membership's role), and are null for every other status. If two invitations to one organisation for one person race, the loser gets `already_member` and its invitation is not consumed.
- `create_organization` raises SQLSTATE `22023` for a name that is empty or longer than 200 characters after trimming whitespace, and `P0002` when the user does not exist.
- `created_by_user_id` (organizations, invitations, reset_links) and `accepted_by_user_id` have no foreign key, like `audit_log.actor_user_id`: history never blocks the removal of a user. Only `memberships.user_id` references `ps_auth."user"`, with ON DELETE RESTRICT (PostgreSQL reports it as SQLSTATE 23503).
- `reset_links.membership_id` references the membership with the composite key and ON DELETE RESTRICT; P1-07 and P1-09 decide what removing a member does to its links.
- `audit_log.entity_id` is a `uuid`; `actor_user_id` may be null (a later system or worker event).
- `audit_log`: UPDATE, DELETE and TRUNCATE are revoked from PUBLIC and the three product roles. The owner (the migration role) keeps its implicit privileges on purpose, so the triggers are what stops it. For the owner, forced row security already hides every row from UPDATE and DELETE (no policy names it); TRUNCATE ignores row security and hits the trigger, and so does any UPDATE or DELETE if the owner first switches forced row security off. A superuser hits the triggers for all three.
- The check query for these rules is `packages/db/src/inventory.ts`; CI runs it through `pnpm test:db` (`inventory.db.test.ts`), which also proves each rule can fail.

### Limits that stay

- The database trusts the API to pass the right `p_user_id`, the same way it trusts `app.org_id`. A compromised API could ask about another user, but each function can only return that one user's memberships or the one invitation behind a token hash.
- `partnersync_migrator` owns the tables and can disable a trigger. Migrations are reviewed; this is outside what the roles can enforce.

### Checks that run in CI (task P1-03)

- Every table in a non-system schema has `organization_id` (or is the tenant root keyed by `id`), row security enabled and forced, and a policy, unless it is listed in `packages/db/rls-allowlist.json` with a reason. Changing the file needs the owner's review (CODEOWNERS).
- Every function in `ps_identity` is `SECURITY DEFINER`, owned by `partnersync_definer`, has a fixed `search_path` in its configuration, and is not executable by PUBLIC. A function added without these fails CI.
- `partnersync_definer` cannot log in, has no BYPASSRLS, no CREATE on any schema, and no table-level privilege in `ps_auth`.
- Every function is called with another organisation's ids and returns nothing of it.

## Consequences

- More SQL to maintain; the cross-organisation tests are the safety net.
- Adding a function means a change to this ADR first (or a new ADR), which the owner reviews.
- The audit table exists from this task, so P1-10 adds the read endpoint and event coverage rather than the table.
