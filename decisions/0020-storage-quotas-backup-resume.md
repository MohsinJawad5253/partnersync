# 0020 Storage quotas, cleanup, backup and resume

- Status: proposed
- Date: 2026-12-29

## Context

Supabase free: 500 MB database, 1 GB files, 50 MB upload limit, no backups, pauses after a week of low activity, restorable for up to a year after pausing.

## Decision

- Configurable defaults: database budget 400 MB, file budget 800 MB, upload limit 20 MB per file, 150 pages per document. Warn at 70 percent, block new uploads at 85 percent. Usage shows in the admin view.
- A file over the limits is rejected before processing with a clear message that states the limit. Part of a document is never processed silently.
- Page images are compressed JPEG and removed by a cleanup job after review. Source PDF and word boxes stay. Orphan files and expired job data are swept on a schedule.
- A scripted backup (`pg_dump` plus file download) runs on the owner's computer and never writes to the public repo. Restore is tested into Docker Compose on synthetic data.
- Documented resume step for a paused Supabase project: open the dashboard, select the project, Resume, then check health and the last scheduler run.

## Consequences

- Free-tier quotas replace a design-level page cap. Raising them is a settings change plus a paid plan.
