# 0019 Scheduler for deadline checks

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Render free has no cron, and in-process timers do not run while the service sleeps. Deadline alerts need an external trigger.

## Options

- cron-job.org. Free, every minute at best, 30 second timeout (the first request after sleep will time out because Render takes about a minute to wake), custom headers, no punctuality guarantee, disables a job after 25 failures in a row.
- GitHub Actions scheduled workflow (public repo). Free for public repos, shortest interval 5 minutes, can be delayed under load, and scheduled workflows may be disabled after about 60 days without repository activity (read from a summary of GitHub's docs, to verify). The workflow can wait for the service to wake and retry, which cron-job.org cannot.

## Decision

The owner prefers GitHub Actions. A workflow runs a few times a day (for example every 6 hours), calls the health endpoint in a loop until the service is awake (up to about 3 minutes), then calls `POST /internal/tick` with a secret header, retrying on failure. The API URL and secret are Actions secrets, never printed (public logs).

- `/internal/tick` is idempotent per schedule slot, records `last_run_at` and result, and catches up on missed slots at startup.
- The admin view shows the last successful run and warns if it is older than expected.
- cron-job.org stays a documented fallback, not used by default.
- No in-process timers. No keep-alive pinging.

## Consequences

- Runs may be late or the workflow may be disabled after inactivity. Startup catch-up and the admin warning cover this.
- A deadline check also counts as database activity for Supabase's inactivity rule. We do not rely on it.
