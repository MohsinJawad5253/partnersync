# 0003 ORM and migrations

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

We need typed queries, JSONB, pgvector, hand-controlled row-level security (RLS), and migrations we can review as SQL. Docs read 2026-12-29.

## Options

- Drizzle ORM. Docs: RLS policies and roles can be declared in schema, pgvector columns and distance helpers exist, custom SQL migrations are supported. Not found: FORCE ROW LEVEL SECURITY, a built-in `SET LOCAL` helper. The docs describe a v1 release candidate (rc.6) while npm's stable line is 0.45.4, and the RLS API shown is v1.
- Kysely. Typed query builder, JSONB supported through a wrapper. Not found in its docs: pgvector helpers, plain `.sql` migrations (migrations are TypeScript modules).
- Prisma. Not evaluated in depth. Known friction with RLS and pgvector is my expectation, not verified.
- Plain `pg` plus SQL files. Maximum control, no type help.

## Decision

Drizzle ORM on the stable 0.45.x line for typed queries and pgvector, with hand-written SQL migration files for roles, RLS policies, FORCE RLS, security-definer functions, triggers and revokes. A tiny wrapper opens a transaction and runs `SET LOCAL app.org_id` (parameterised through `set_config`, never string interpolation). Drizzle v1 is adopted only after a stable release and a new ADR.

## Consequences

- Schema truth for security lives in SQL files and is covered by tests, not by ORM features.
- If Drizzle blocks us, Kysely or plain `pg` can replace it because the SQL is ours.
- Phase 1 verifies the wrapper on pooled connections.
