# 0007 Free-tier hosting for demos and synthetic data

- Status: accepted (by the owner on 2026-12-29, with the changes listed in Decision)
- Date: 2026-12-29
- Limits read from official pages on 2026-12-29. Most pages show no date, so this is the read date. Full list: `docs/free-tier-limits.md`.

## Context

Hard constraint: everything runs on free services. Never create a paid resource, start a trial that converts to paid, or add a payment card. Everything also runs locally with Docker Compose. Providers sit behind interfaces and settings so a move to paid hosting needs no rewrite. This setup is for demos and synthetic data only, not real MOUs or production.

## Options

- Vercel Hobby, Render free, Supabase free (chosen, below).
- AWS (ap-south-1): superseded, not free.
- Neon plus Fly.io plus R2: kept as the fallback if the Supabase proof (P0-12) fails.

## Decision

- Web: Vercel Hobby. UNVERIFIED: Hobby is treated as non-commercial. The terms page could not be read, so the exact wording is unconfirmed. The web app proxies `/api/*` to the API so cookies are first party.
- API: one Render free web service (512 MB RAM, 0.1 CPU, sleeps after 15 minutes without inbound traffic, about one minute to wake, 750 instance hours a month, ephemeral disk, outbound SMTP ports blocked, no free workers or cron). `apps/worker` is a separate module started in the API process by `WORKER_MODE=inline`, or alone with `standalone`.
- Database and files: Supabase free used only as PostgreSQL (with pgvector) and private storage. Our Express API, auth and RLS are used. The Supabase Data API is not used: disabled, with all privileges revoked from `anon` and `authenticated`, and a test checks it. Storage buckets stay private. The app uses its own role without BYPASSRLS through the pooler (the default `postgres` role has BYPASSRLS). Proved in P0-12 before anything else depends on it.
- LLM and embeddings: ADR 0006. OCR: ADR 0005. Email: none (ADR 0018). Scheduler: ADR 0019. Quotas, backup, resume: ADR 0020.
- Mobile: Expo. Android APK, or iOS Simulator. Real iPhone support through Expo Go is re-checked at the start of Phase 7 against Expo's docs. No app store release in v1.

## Design for the limits

- Jobs are saved in PostgreSQL, processed one page at a time at low concurrency, leased with heartbeats and resumed after restart (ADR 0008).
- Long documents may pause and show "paused, will resume" with pages completed. The same worker can run on the owner's computer against the hosted queue.
- No keep-alive pings. The UI shows "waking up".
- Load tests run against local Docker only.

## Consequences

- Demo-grade: cold starts, slow OCR, small quotas, no backups unless our script runs, projects pause after a week of low activity.
- Render may suspend a free service that makes uncommonly high outbound traffic (database, API and storage calls are its examples). We keep traffic small and measure in Phase 2.
- Upgrade path: Vercel Pro, a paid Render instance, Supabase Pro or any Postgres plus S3, a paid LLM tier with no-retention terms, India hosting. Needed before any real MOU.
