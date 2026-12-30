# 0009 Tenant isolation with row-level security

- Status: accepted (by the owner), after the hosted proof passed: a role without BYPASSRLS is held back by RLS through both poolers of a free Supabase project, including reused connections
- Date: 2026-12-29

## Context

Every tenant table has `organization_id`, enforced in the API and by RLS. Supabase's default role bypasses RLS, so the app needs its own role.

## Options

- Use Supabase's default role for the app: it bypasses RLS, so RLS would not apply to the app. Rejected.
- A dedicated bypass role for flows that run before an organisation is known (login, invitations): rejected in favour of a few narrow `SECURITY DEFINER` functions.
- App and worker roles without BYPASSRLS, `FORCE ROW LEVEL SECURITY` and per-transaction `app.org_id`, plus the narrow functions: chosen.

## Decision

- Policy: `organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid` with `FORCE ROW LEVEL SECURITY`. A missing or empty setting returns zero rows.
- The app and worker roles are non-owner, non-superuser, without BYPASSRLS. Migrations run as a separate role.
- `SET LOCAL app.org_id` (through `set_config(..., true)`) inside every transaction. Tested on reused pooled connections: org A, then no setting, then empty string, same connection.
- Composite foreign keys `(organization_id, id)` stop cross-tenant references.
- Before an org is known there is no bypass role. A few `SECURITY DEFINER` functions with pinned `search_path`, each with its own tests: credential lookup by email, membership listing for an authenticated user id, invitation acceptance by token hash, worker job pickup. Each is listed here when added.
- CI introspects every table. Each must have `organization_id`, RLS and a policy, unless it is in `packages/db/rls-allowlist.json` with a reason. Changing the file needs the owner's review (CODEOWNERS).
- `ledger_entries` and `audit_log`: UPDATE and DELETE revoked plus a raising trigger.
- Supabase specifics: Data API disabled, `anon` and `authenticated` have no grants, buckets private.

## Consequences

- More SQL to maintain. The isolation suite is the safety net and runs on every PR.
- P0-12 proves the role behaviour on a free Supabase project before Phase 1 builds on it.
