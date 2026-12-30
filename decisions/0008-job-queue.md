# 0008 Job queue

- Status: proposed, held by the owner on 2026-12-30 until pg-boss works through a Supabase pooler mode that supports it (checked by the hosted proof, docs/supabase-proof.md)
- Date: 2026-12-29

## Context

Postgres is the only database. Jobs must survive restarts and sleeping, run on the hosted API process or on a local machine, and never run the same page twice at once.

## Options

- pg-boss (Postgres, `SKIP LOCKED`). Registry 12.43.0 needs Node 22.12 or newer. Behaviour through the Supabase pooler is untested.
- Graphile Worker (Postgres). Similar.
- Redis-based queues: extra service, not free-friendly.

## Decision

pg-boss, in its own schema (RLS allowlist). Job payloads carry `organization_id`. The worker sets `app.org_id` per job and re-checks that the referenced record exists under that org.

- Work is split per page and stage with a unique key `(document_id, page_no, stage)` and a lease with heartbeat, so two workers never process the same page and a crashed worker's lease expires.
- Concurrency is 1 by default. Retries use backoff. Dead-lettered jobs are visible in the admin view.
- pg-boss needs session features (advisory locks, possible `LISTEN`). If the transaction-mode pooler breaks them, workers use the session pooler (port 5432) or the direct connection.

## Consequences

- Phase 2 tests kill the process mid-document and check resume without repeating pages, and run two workers on one queue.
- Moving to Redis or a hosted queue later is possible behind a `Queue` interface.
