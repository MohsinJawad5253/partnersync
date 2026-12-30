# Free-tier limits

This setup is for demos and synthetic data only. It is not for real MOUs or production use. Limits were read from official pages on 2026-12-29. Most pages show no date, so the read date is the reference. Limits change, so each phase re-checks the services it first uses. Decision record: `decisions/0007-free-tier-hosting.md`.

Items marked NOT CONFIRMED were not found on a page I could read.

## Vercel Hobby (web)

- Limits: 100 GB fast data transfer, 1,000,000 function invocations, functions up to 300 s, 100 deployments a day. Sources: vercel.com/docs/limits, /docs/plans/hobby, /docs/limits/fair-use-guidelines.
- At the limit: wait about 30 days for most features, and Vercel can pause a Hobby team that exceeds limits. No overage charge is described for Hobby.
- UNVERIFIED: Hobby is treated as non-commercial use only. The terms page could not be read. Card at signup: NOT CONFIRMED.
- Upgrade path: Vercel Pro.

## Render free web service (API and worker)

- Limits: 512 MB RAM, 0.1 CPU, spins down after 15 minutes without inbound traffic (about a minute to wake), 750 instance hours a month shared across the workspace, ephemeral disk, may restart at any time. Source: render.com/docs/free, /pricing.
- Outbound ports 25, 465 and 587 are blocked. No free background workers or cron jobs.
- Workspace allowance 5 GB bandwidth and 500 build minutes a month. Without a payment method, free services are suspended when bandwidth runs out and new builds are disabled when build minutes run out, until next month.
- May suspend a free service that makes uncommonly high outbound traffic (external database, API and storage calls are given as examples).
- At the limit: suspended or sleeping. Our UI shows "waking up". No keep-alive pings.
- Card: NOT CONFIRMED as required.
- Upgrade path: a paid instance, or a separate background worker service.

## Supabase free (PostgreSQL and files)

- Limits: 500 MB database, 1 GB files, 50 MB max upload, 5 GB egress, 2 active projects, 60 database connections, pooler 200 clients. Source: supabase.com/pricing and docs.
- No automatic backups. Pauses after 7 days of low activity. Resume from the dashboard (data and configuration are kept). A paused project can be restored for up to 1 year.
- At the quota: warning, then restrictions such as a read-only database, or 402 on storage uploads and downloads, until the next cycle. No overage charge on Free.
- The default `postgres` role bypasses RLS, so we use our own role through the pooler (P0-12 proves it). The Data API is disabled and unused. Buckets are private.
- NOT CONFIRMED in docs: Free-plan permission for `CREATE ROLE`, pgvector, signed URLs and the S3 protocol on Free (documented without a plan restriction).
- Upgrade path: Supabase Pro (backups, no pausing), or any Postgres plus S3 storage.
- Our protection: quotas (ADR 0020), scripted backup with a tested restore, a documented resume step.

## Gemini API free tier (LLM and embeddings)

- Content on the free tier is used to improve Google products and human reviewers may read it, so only synthetic documents are used. Terms effective 2026-03-23. India is on the available-regions list.
- Per-model free rate limits for text models were NOT CONFIRMED on the pages I could read. The owner provides the numbers from AI Studio before Phase 3. Structured JSON output support: NOT CONFIRMED from docs. Card requirement: NOT CONFIRMED. We attach no billing account.
- At the limit: requests are queued by our shared rate limiter, retried with backoff, and shown as "queued".
- Upgrade path: a paid tier with no-retention terms, or another provider behind the same interface.

## Groq free tier (fallback LLM)

- As read: 10 requests a minute, 100 a day, 8,000 tokens a minute, 200,000 tokens a day for some models. The plan column of that table is unlabelled. Not retained by default, abuse logs up to 30 days.
- Mistral free mode has no API usage and is excluded.

## OCR (Tesseract)

- Open source, runs inside our own process. The limit is our 512 MB and 0.1 CPU. Benchmarked at the start of Phase 2. If too slow, the same worker runs on the owner's computer against the hosted queue.
- Upgrade path: a cloud OCR provider behind the same interface.

## Email

- None in v1. Render blocks SMTP ports, Resend free needs a verified domain to send to others, and domain-less sending was not confirmed for Mailjet, SMTP2GO or Brevo. In-app alerts and Expo push are used. See ADR 0018.

## Scheduler

- GitHub Actions scheduled workflow (public repo): free, shortest interval 5 minutes, may be delayed, may be disabled after long inactivity (verify wording). Fallback: cron-job.org (free, 30 s timeout, no punctuality guarantee).
- At the limit: a missed or late run. Startup catch-up covers it, and the admin view shows the last successful run. See ADR 0019.

## Expo and mobile

- Expo push service: free of charge, 600 notifications a second per project, no SLA. Push does not work in Expo Go from SDK 53 and needs a development build or APK.
- EAS free plan: up to 15 Android builds (period NOT CONFIRMED), low-priority queue with possible waits of 90 minutes or more, 45 minute timeout. `eas build --local` needs an Expo login and the Android SDK.
- Real iPhone through Expo Go: Expo's docs (read 2026-12-29) say a paid Apple Developer subscription is needed. The owner reports a December 2026 source saying otherwise. Re-checked at the start of Phase 7. Until then, iOS means the Simulator.
- No app store release in v1.

## GitHub (public repo)

- Protected branches and Actions are free for public repositories. Everything committed is public. See ADR 0017.

## What happens when everything runs out

- The system degrades to read-only or sleeping. No part of the setup can create a charge, because no card or billing account is attached anywhere.
