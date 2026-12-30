# PartnerSync: plan v4 (free-tier hosting, approvals applied)

Facts checked today: npm registry versions, Docker present, Node 20.19.5 and no pnpm locally, no GitHub remote, no `gh` CLI.
Rattle facts come from its README page only (research preview, not maintained).

## Changes in v4 (your approvals of v3)

- Approved: the free-only plan and ADR 0007. ADR files and `docs/free-tier-limits.md` are now written in `decisions/` and `docs/`.
- Repo is public. The private context file now lives outside the repo and is gitignored. The unpushed initial commit was amended and no reachable object contains it. Names of real organisations are removed from public files. `docs/domain.md` holds the domain knowledge without real names. A scan report is produced before any push, and I do not push.
- Email: none in v1. In-app alerts are the reliable channel, push is extra. Invitations and password resets use single-use, expiring links that an admin copies. Links are hashed at rest, shown once, and never logged.
- AI limits: configurable and conservative until you send the AI Studio numbers before Phase 3. One rate limiter, stored in Postgres, is shared by every job and every worker, because limits are per project.
- Long jobs: they may pause and resume. The UI shows "paused, will resume" with pages completed. The same worker can run on your computer. Page-level leases and `SKIP LOCKED` ensure two workers never process the same page.
- Supabase proof moved from Phase 1 to Phase 0 (task P0-12). It needs your account. I prepared the script and instructions, and I wait for you to create the project and fill `.env`. If it fails, I stop and compare Neon.
- Supabase Data API is not used: disabled, and anon and authenticated roles have no grants. A test checks it. Storage buckets stay private.
- Scheduler: ADR 0019 compares cron-job.org with a scheduled GitHub Actions workflow. I recommend your choice, GitHub Actions, with startup catch-up and the last successful run shown in the admin view.
- Mobile: Phase 7 starts by re-checking Expo Go on a real iPhone against Expo's docs before choosing the SDK.
- Vercel Hobby is treated as non-commercial and marked unverified in the ADR.
- Limits: 20 MB and 150 pages are configurable defaults. Larger files are rejected with a clear message. Part of a document is never processed silently.
- ADR findings: Drizzle's npm stable line is 0.45.x while its docs describe a v1 release candidate, and FORCE RLS and `SET LOCAL` are not built in. So SQL migrations for roles, RLS and functions are hand-written. Better Auth is used for credentials, sessions and bearer tokens only. Organisations, memberships and invitations stay in our own RLS tables.

## Changes in v3 (free services only; this overrides every hosting item above)

- AWS and every paid option are removed. Nothing paid is created, no trial, no card. If something cannot be done free, I stop and give you options.
- Target setup, demo and synthetic data only: Vercel Hobby (web), Render free (API, with the worker as a module that can run inside it), Supabase free (Postgres and files only), a free LLM tier, Tesseract OCR, Expo Android APK or iOS Simulator. Everything also runs locally in Docker Compose. All providers sit behind interfaces and settings.
- Details, limits and sources are in ADR 0007 (draft at the end of this file). Limits were read on 2026-12-29. Most pages show no date, so I record the read date.
- Where your proposal needs a change (each is explained in ADR 0007):
  - Supabase's default `postgres` role has BYPASSRLS. The app must use its own role, created in SQL, through the pooler. Whether the Free plan allows `CREATE ROLE` is not stated in the docs, so Phase 1 proves it on day one or we stop.
  - Render may suspend a free service that makes "uncommonly high" outbound traffic. Its own examples are external database and object storage access, which is what we do. Files go browser to storage directly and the worker reads one page at a time. Measured in Phase 2.
  - Render sleeps after 15 minutes without inbound traffic and background work does not count. A job can pause mid-run if nobody has the page open. Jobs live in Postgres, run per page, and resume on the next wake. No keep-alive pings.
  - cron-job.org times out after 30 seconds and Render takes about a minute to wake, so the first call after sleep will fail. The endpoint is idempotent, startup catches up, and a second offset schedule covers it.
  - Resend free cannot send to other people without a verified domain. I could not confirm a domain-less option at Brevo, SMTP2GO or Mailjet from their docs. v1 alerts are in-app plus Expo push. Email stays behind an interface, off by default.
  - A real iPhone needs a paid Apple Developer subscription for Expo Go, per Expo's docs. iOS means the Simulator on your Mac. Expo Go from SDK 53 has no push, so push needs a development build or APK.
  - Free quotas replace "no page cap". Pages are limited by storage and database budgets, not a design cap (details in section 3).
- Needs your decision (section 7 and ADR 0007): public or private GitHub repo before P0-05; email approach; Gemini free limits that I cannot see without your account.
- Not written yet: `docs/free-tier-limits.md` and the ADR files. I will create them after you approve this.
- Repo state: P0-01 files and a finished `pnpm install` are in the working tree, uncommitted. The initial commit is local only.

## Changes in v2 (previous round)

- Answers Q1 to Q8 and the A1 correction are folded in (sections 1 and 1b).
- New activation step (section 3b): approved terms become project, installments and obligations in one idempotent transaction. Amendments never rewrite paid installments.
- Shortfall redesigned (section 3c): original amounts are immutable, carry-forward is a derived view. Worked examples are there for your approval before Phase 4.
- RLS uses `NULLIF(current_setting('app.org_id', true), '')::uuid`. Pre-org flows go through a few narrow functions, no bypass role. CI table check has a reviewed allowlist.
- Vector search starts as exact, org-scoped. HNSW only after measurements.
- Extraction: no trust in model confidence. Money, date and party conflicts always go to a person and are excluded from bulk approve. Quotes are matched after normalisation and across pages. Failed and missing fields are shown.
- AI eval: replay on normal PRs. Live eval, with a cost cap, before merging any prompt, model, schema, chunking or OCR change.
- Rattle spike moved to the start of Phase 4, 2 days. Phase 0 only records the decision. Wording is "proves the Rattle model".
- Expo shell moved to Phase 7. Phase 1 only proves mobile token auth through API tests.
- Privacy rules added (section 3d), including the audit log and backups.
- Hosting comparison is superseded by v3 (free tiers only).
- GitHub protected-branch question answered below. Each later phase is broken into tasks and approved by you before it starts.

## 0. Challenges that still stand

- Local git hooks can be bypassed. The real gate is protected `main` plus required CI. See the GitHub note in section 7.
- The tester's PASS lives outside the tree (git note keyed by SHA), because a commit would change HEAD.
- "No page cap" still needs per-org page and cost budgets, a max file size and per-page jobs.
- Packages are created when their first task needs them.

## 1. Assumptions

- A1. PartnerSync is multi-tenant. A skilling nonprofit is the example user, not a confirmed customer.
- A2. English only. Rupees only, stored as paise, currency column kept.
- A3. Default org time zone Asia/Kolkata. Contract dates are `date`.
- A4. This setup is for demos and synthetic data only, not real MOUs and not production. Before any real MOU: India hosting, no-retention LLM terms and automatic backups must exist. Free tiers cannot provide them, so that is a gate and an upgrade path, not a v1 feature.
- A5. Financial terms are approved by Finance or Admin, other terms by Program Manager or Admin.
- A6. Overpayment becomes unapplied credit. Finance applies it explicitly.
- A7. TDS is a deduction that counts towards settling the installment. GST is a separate invoice amount, never withheld tax and never a shortfall.
- A8. An amendment is a new MOU version. Old versions stay readable.
- A9. No second approver in v1. Reversals need a reason.
- A10. Funders have no logins. The original problem statement is missing, so anything judged against it is unknown.

## 1b. Decisions recorded and open questions

- Decided: one role per org, org switcher. English only. Synthetic MOUs first, you add redacted real ones where you have permission. System recommends, a person decides extend or close.
- Open Q1. What GLR means. Until confirmed, it is a generic obligation schedule: label, cadence (monthly, quarterly, half-yearly, yearly, custom) and due offset are configurable per project. Raising one does not create an invoice.
- Open Q2. Is the due offset counted from period end or from a fixed date? Is a "raised" obligation later "accepted" by the funder?
- Open Q3. Is TDS recorded per payment, or per invoice when a certificate arrives? The examples assume per payment.
- Open Q4. Are shortfalls ever written off? I propose an Admin-only write-off entry with a reason.

## 2. Architecture

```mermaid
flowchart LR
  Web[apps/web Next.js] --> API
  Mobile[apps/mobile Expo, Phase 7] --> API
  API[apps/api Express REST + OpenAPI] --> PG[(PostgreSQL + pgvector + RLS)]
  API --> S3[(Private S3 bucket)]
  API -->|enqueue| Q[(pg-boss queue in Postgres)]
  Q --> W[apps/worker]
  W --> OCR[[OCR provider interface]]
  W --> LLM[[LLM provider interface]]
  W --> EMB[[Embedding provider interface]]
  W --> PG
  W --> S3
  W -->|alerts| Mail[Email and push]
  API --> Dom[packages/domain pure rules]
  W --> Dom
```

- Next.js renders and calls the API. No business logic, no direct DB access.
- Live progress over server-sent events fed from job rows.
- Review UI uses page images plus word boxes for source highlighting.

Repository (created on demand):

- `apps/web`, `apps/api`, `apps/worker`, `apps/mobile` (Phase 7)
- `packages/domain`, `db`, `contracts`, `api-client`, `ai`, `config`
- `verified/` (Phase 4), `decisions/`, `task.md`, `CLAUDE.md`, `.claude/`, `docs/`

## 3. Database

- Core: organizations (timezone), users, memberships (role), invitations, audit_log.
- funders, projects, mous, mou_versions (version_no, dates, status, supersedes_id).
- documents (sha256, storage key), document_pages (text, word boxes), chunks (text, page, tsvector, embedding).
- extraction_runs (model, prompt version, tokens, cost, latency).
- extracted_fields: key, value JSONB, page(s), clause_ref, quoted_text, bbox, review_status (proposed, edited, approved, rejected, failed, missing), reviewer, reviewed_at.
- mou_terms: approved snapshot only. Payments, alerts, reports read this and never extracted_fields.
- installments, invoices (number, principal_paise, gst_paise, file hash), ledger_entries, obligations, alerts, qa_sessions, idempotency_keys.
- Indexes: `organization_id` leads every tenant index. GIN on tsvector. Unique (org, funder, normalised invoice number). Unique (org, idempotency_key). Partial index on open obligations by due_date.
- Vector search: start with exact distance scoped by organization_id and mou_id. HNSW cannot lead with organization_id and tenant filtering can cut recall. Add HNSW or per-org partial indexes only after a recall and latency measurement says it is needed.
- Money is bigint paise. Timestamps are timestamptz UTC. Contract dates are `date`, evaluated in the org time zone.
- Free-tier quotas (proposed, settings-driven): database budget 400 MB of Supabase's 500 MB, file budget 800 MB of 1 GB, upload limit 20 MB per file (Supabase allows 50 MB), default 150 pages per document in free mode. Warn at 70 percent, block new uploads at 85 percent, show usage in an admin view.
- Page images are stored as compressed JPEG and removed by a cleanup job after review. Source PDF and word boxes stay. Orphan files and expired job data are swept on a schedule.
- AI and OCR results are cached by file hash, section hash, prompt version and model, so a retry or re-upload costs nothing.

RLS:

- Every tenant table: `organization_id NOT NULL`, FORCE ROW LEVEL SECURITY, policy `organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid`. A missing or empty setting gives zero rows, never an error or all rows.
- API and worker run `SET LOCAL app.org_id` inside each transaction. App role is not owner, has no BYPASSRLS. Migrations use a separate role.
- Test: run on reused pooled connections. A transaction for org A, then one with no setting, then one with an empty string, on the same connection. The last two must see nothing.
- Composite foreign keys (organization_id, id) block cross-tenant references.
- Before an org is known there is no bypass role. Instead, a handful of SECURITY DEFINER functions, each doing one narrow thing and owned by a dedicated role:
  - login: fetch credentials by email (users table is global, holds no org data)
  - membership lookup: list memberships for an authenticated user id
  - invitation acceptance: look up by token hash, create the membership, mark used, in one transaction
  - worker job pickup: pg-boss claims the job from its own schema, then the worker sets `app.org_id` from the payload and re-checks that the referenced record exists under that org
- Each function has its own test, a pinned `search_path`, and is listed in an ADR.
- CI table check: every table must have organization_id plus RLS plus a policy, unless it is in `packages/db/rls-allowlist.json`. Each allowlist entry has a reason (users, sessions, verification tokens, pg-boss schema, migrations table). Changing the file needs review by you via CODEOWNERS.
- `ledger_entries` and `audit_log`: UPDATE and DELETE revoked, plus a raising trigger.

## 3b. Activation step

- Endpoint: `POST /v1/mou-versions/:id/activate` with an `Idempotency-Key`. One database transaction does all of it or nothing.
- Preconditions: every required field is approved, none is failed or missing, no unresolved conflict, user has the right role for each field category.
- It creates or links the funder and project, the installments, and the obligations (MOU expiry, reports). Every created record stores `source_term_id` and `mou_version_id`.
- Idempotent through unique (mou_version_id, source_term_id, kind). A retry returns the same records.
- Amendment (new MOU version activated on an existing project):
  - Unpaid installments with no ledger entries are superseded and recreated from the new terms.
  - Installments with any ledger entry (paid or partly paid) are frozen. Their original amount never changes.
  - A changed amount on a frozen installment creates a new adjustment installment for the difference (or a credit if negative), linked by `adjusts_installment_id`.
  - If the amended total is below what is already settled, activation stops and shows Finance the difference to resolve.
  - Obligations not yet raised are replaced. Raised ones stay.
- Thin path: minimal funder and project records come with this step in Phase 3, plus a basic dashboard that lists activated MOUs, next due dates and installment totals.

## 3c. Shortfall (draft for your approval before Phase 4)

Rules:

- An installment's due amount is fixed by its MOU version and never edited.
- Settled amount = principal payments + TDS deductions - reversals, allocated to that installment. GST is tracked on the invoice and is not part of settling.
- Shortfall of an installment = due - settled, if positive, and only once it has begun.
- Shortfall begins at the earlier of: the due date passing (plus a configurable grace of 0 days), or Finance marking the installment "closed with shortfall". I recommend this over "begins on any partial payment", because the funder may pay the rest next week and an early shortfall creates noise.
- Carry-forward is a view only. Requested amount for installment k = due(k) + sum of begun shortfalls of earlier installments. Total owed = sum of due - sum of settled (capped per installment), computed once, so nothing is counted twice.
- Overpayment beyond an installment's due is unapplied credit, shown separately and never auto-applied.

Worked examples (installments I1 ₹5,00,000, I2 ₹3,00,000, I3 ₹2,00,000; total ₹10,00,000):

- Partial payment. I1 gets ₹4,00,000. Before the due date I1 is "partially paid", no shortfall. After the due date shortfall is ₹1,00,000. I2 requested becomes ₹4,00,000, I3 stays ₹2,00,000. Total owed is ₹6,00,000, not ₹7,00,000. If ₹1,00,000 arrives later, shortfall is 0 and I2 returns to ₹3,00,000.
- Overpayment. I1 gets ₹5,50,000. I1 settles at ₹5,00,000. ₹50,000 is unapplied credit. Total owed stays ₹5,00,000 until Finance applies the credit to I2, which then needs ₹2,50,000 more.
- TDS. I1 payment ₹4,50,000 plus a TDS deduction of ₹50,000 settles I1 fully, no shortfall. If the TDS is recorded after the due date, a ₹50,000 shortfall shows until then, then clears.
- GST. Invoice for I1 is ₹5,00,000 plus ₹90,000 GST. A payment of ₹5,90,000 settles I1 (₹5,00,000) and the GST amount. Unpaid GST shows as "GST outstanding" and never as shortfall.
- Reversal. A ₹4,00,000 payment entered on the wrong installment is reversed with a reason. A reversing entry of -₹4,00,000 is appended, the original stays, and every derived figure recomputes. The corrected payment is a new entry.
- Last installment. I3 gets ₹1,50,000 after its due date. Shortfall ₹50,000 has no next installment, so it stays open as a "final shortfall", raises an alert, and blocks marking the MOU complete until it is paid or written off by an Admin with a reason.

## 3d. Privacy

- Personal data held: user name and email, sessions and IPs, contact persons named in MOUs (extracted fields and chunks), audit log actor.
- Retention (configurable per org, defaults proposed): audit log 7 years, ledger 8 years, MOU documents for the contract life plus 8 years, sessions 30 days, job payloads 30 days, LLM request logs hold no document text.
- Export: an Admin can export a person's data as JSON (`privacy.export` is Admin only in the permission matrix; whether a person may also export their own data is decided when the privacy phase is built). Org export of all data is a documented procedure.
- Deletion: a deleted user is pseudonymised (name and email replaced by a tombstone, id kept). The audit log stores actor ids and field names, never personal values, so it stays append-only and still valid. Personal data in MOUs is erased from derived data (fields, chunks, embeddings) on request. The source document is kept where law or contract requires, and that exception is logged.
- Backups: erased data can survive in backups until they expire (proposed 35 days). Erasures are kept in a minimal erasure log, and a restore procedure replays it before the system is opened again. The restore drill tests this.

## 4. API and permissions

- All under `/v1`, org from the session, Zod validated, OpenAPI generated.
- Areas: auth, orgs, invitations, members, mous (upload, versions, fields, review, approve, activate), documents (signed URL, progress), funders, projects, installments, invoices, ledger, obligations, alerts, risk, dashboard, search and ask, reports, audit-log, privacy (export, erase).
- Upload, activation and payment endpoints need an `Idempotency-Key`.
- Admin: everything, including members, audit log, write-offs, extend or close decision.
- Program Manager: upload, review and approve non-financial fields, obligations, acknowledge recommendations.
- Finance: invoices, payments, reversals with reason, approve financial fields, exports.
- Viewer: read dashboard, MOUs and reports. No exports, no audit log, no finance data (invoices, payments, balances, write-offs). See `docs/permission-matrix.md`.
- Everyone can ask cited questions about what they can read.
- Mobile token auth is proven through API tests in Phase 1 (bearer token, refresh, revoke).

## 5. Phases (stop for approval after each; before each, tasks go into task.md for your approval)

Phase 0 Foundation. Tasks in section 5a. Rattle is only a decision record here.
Phase 1 Identity. Orgs, memberships, invitations, roles, sessions on web, bearer-token auth proven by API tests only, RLS with the pre-org functions, audit log, isolation suite. No Expo app.

- Exit: two orgs cannot see each other's data by any route, pooled-connection tests pass, allowlist check works.
- Demo: two browsers, two orgs, other org's IDs return 404.

Phase 2 Ingestion. First task is an OCR benchmark inside a 512 MB RAM, 0.1 CPU container (Docker limits), measuring seconds and peak memory per page with Tesseract TSV output (word positions). Then signed uploads straight to storage, jobs saved in Postgres, one page at a time at low concurrency, resume after a restart, progress stream, a clear "waking up" state. If the benchmark is too slow, the same worker runs on your computer against the hosted queue for long documents. Exit: a scanned 100-page file completes (hosted or local worker), a killed process resumes without repeating pages.

Phase 3 Extraction, review, activation (thin path). Sections extracted in full, merged, validated. Review screen with highlights. Activation transaction. Minimal funder and project. Minimal dashboard.

- Extraction rules:
  - Model confidence is not trusted. Reviewer sees evidence quality (quote found, how many sections agree), not a score.
  - Conflicting money, date or party values always go to a person. Those fields are excluded from bulk approve.
  - A quote counts as found after whitespace and OCR-artifact normalisation, and clauses spanning pages are matched across both.
  - Failed and missing fields appear in the review list with a reason. Nothing is dropped silently.
- Exit: unapproved values never reach mou_terms. Demo: upload, review, approve, activate, see it on the dashboard.

Phase 4 Finance. Starts with the 2-day Rattle spike. Then funders, installments, invoices, ledger and the domain rules in section 3c. Exit: property tests, plus identical results with the Rattle model if the spike succeeded.
Phase 5 Deadlines. Obligations, classifier, in-app alerts and Expo push, risk view with reasons, recommendation only. Scheduling: an external free scheduler (cron-job.org, with GitHub Actions only as a backup in a public repo) calls a secured, idempotent endpoint. Missed runs are caught up at startup. No in-process timers. Email only if ADR 0018 allows it.
Phase 6 Search and reports. Hybrid search (full-text plus exact vector), cited Q&A with "not found", master sheet, Excel and PDF.
Phase 7 Mobile. Expo shell, dashboard, alerts, approvals, camera scan, MOU lookup, offline read. Delivery: Android APK (local `eas build --local` or EAS free builds, 15 builds, low-priority queue) and the iOS Simulator. No app store release in v1.
Phase 8 Hardening (not production hosting). Load tests run against local Docker only, never the free services. Security review, observability, scripted database and file backup with a tested restore (including erasure replay), accessibility, runbooks including how to resume a paused Supabase project.

## 5a. Phase 0 tasks

- P0-01 Monorepo: pnpm, Turborepo, strict TS, ESLint, Prettier, Vitest. Accept: build, lint, types and test pass on one package.
- P0-02 CLAUDE.md, task.md, ADR template, ADR 0001. Accept: task fields as you specified.
- P0-03 Version matrix from registries and docs, recorded in an ADR. Accept: pinned versions and engine requirements listed.
- P0-04 Docker Compose: Postgres with pgvector, an S3-compatible store, Mailpit. Accept: containers healthy, a script connects to each, the app role cannot bypass RLS.
- P0-05 CI workflow (lint, types, unit, secret scan, audit). Accept: workflow file valid and runs the same commands as `pnpm check`. Protection is set by you after the first push.
- P0-06 Three agents with minimal tools. Accept: files reviewed.
- P0-07 PreToolUse hooks, pre-push check, blocked-action test script. Accept: every forbidden action is blocked in the script.
- P0-08 Threat model, one page. Accept: each threat maps to a mitigation task or test.
- P0-09 Skills search (find-skills). Accept: list with source, installs, purpose, reason. Nothing installed until you approve.
- P0-10 ADRs: proposed ADRs 0002 to 0015, each with status "proposed" until you accept. Rattle decision recorded (defer to Phase 4).
- P0-12 Supabase RLS proof on a free project (needs your account): custom role without BYPASSRLS, login through the pooler, blocked by RLS including reused connections, Data API disabled, buckets private. Accept: script passes, otherwise stop and compare Neon.
- P0-11 `docs/free-tier-limits.md`: every limit, what happens at the limit, the upgrade path, and the statement that this setup is for demos and synthetic data only. Accept: each limit has a source URL and read date.
- Local setup needed: Node 24 and pnpm (your Node is 20.19.5). Done through user-level corepack or a version manager, nothing global without asking.

## 5b. Phase 1 tasks (approved 2026-12-30 with changes; full text in task.md)

- Order: P1-01 spike (one day, hard stop at 6 hours), P1-02 roles and migrations as a non-superuser with CREATEROLE plus a PgBouncer twin, P1-03 schema, RLS and narrow functions, P1-04 permission matrix, P1-05 API skeleton, P1-06 auth, P1-07 organizations and members, P1-08 invitations, P1-09 admin reset links, P1-10 audit log, P1-11 isolation suite, P1-12 minimal web, P1-13 hosted check (owner), P1-14 close-out.
- Pull requests: A is P1-01 to P1-04, B is P1-05 to P1-10, C is P1-11, P1-12 and P1-14 after the owner runs P1-13. The owner approves before each starts.
- Before an organization is known there is no bypass role. A non-login `partnersync_definer` owns a few functions with a fixed `search_path` and no PUBLIC execute, and has column-level rights in `ps_auth` only. Better Auth runs as `partnersync_auth` in its own schema; `partnersync_app` cannot read it.
- Hosted demo: the owner bootstraps the first organization and Admin with a script; sign-up needs a valid invitation, enforced on the server; `partnersync_app` has no EXECUTE on `create_organization`.
- Invitation and reset links: hashed or not stored, shown once, single organization members only for admin resets, no email verification (having the link is the proof, documented). Sessions: 7 days sliding for web and bearer, revoked on password change. Mobile session length is decided in Phase 7.
- No deploy in Phase 1. No named prepared statements anywhere: only `packages/db` imports `pg`, and its wrapper rejects a named query.
- If the P1-01 spike fails, the options (auth pool on the session pooler, Supabase Auth on the free plan, own implementation) go to the owner. None starts without approval.

## 6. ADR list

- 0001 Record decisions. 0002 Toolchain and version pins. 0003 ORM and migrations (lean Drizzle or Kysely, SQL-first migrations).
- 0004 Auth (Better Auth, Clerk, Auth.js, Keycloak; lean Better Auth, with a docs check for bearer tokens, invitations and organizations).
- 0005 OCR (cloud vendor with word boxes and an India region, plus Tesseract for dev and tests).
- 0006 LLM and embeddings, structured output, provider retention, no-retention gate.
- 0007 Free-tier hosting and limits (draft below). 0008 Queue (pg-boss, with revisit thresholds).
- 0009 Tenant isolation with RLS and pre-org functions. 0010 Money, dates, time zones.
- 0011 Ledger, shortfall as derived view, versioned MOUs, activation. 0012 Verification strategy and Rattle deferral.
- 0013 Agent workflow and enforcement. 0014 Search design (exact first, HNSW on evidence). 0015 Privacy, retention, erasure. 0016 Approved skills (after your approval). 0017 Source control and branch protection. 0018 Email delivery. 0019 Scheduler and wake-up behaviour. 0020 Storage quotas, cleanup, backup and resume.

The ADR 0007 draft is at the end of this file.

## 7. Agents, hooks, handoff

- builder: Read, Grep, Glob, Edit, Write, Bash. Hooks allow branch create, add, commit, pnpm. Deny push, merge, main checkout, and edits under `.claude/`, `.github/`, `verified/evidence`.
- tester: Read, Grep, Glob, Bash, and Edit/Write only on test paths. Runs in a clean `git worktree` at the exact SHA. Returns PASS or FAIL with evidence tied to the SHA. New tests are committed and the final commit re-run.
- shipper: Read and Bash only. Allowed: push the feature branch, open a PR. Denied: force flags, main, merge, deploy, edits.
- Flow: main session → builder → tester → shipper (only if PASS SHA equals HEAD) → CI → you merge. FAIL goes back to builder. Third failure marks the task blocked and I ask you.
- Pre-push hook refuses without a matching tester note. CI plus protected `main` are the real backstop.
- Bootstrap note: agents cannot be used to build themselves. Phase 0 tasks are done by the main session on feature branches. The agents are first used in Phase 1.
- GitHub: the repo is public (your decision), so protected `main` and Actions are free. Before the first push: a full-history and all-files scan for secrets, personal data and real organisation names, then you see the scan result and file list. I do not push.
- Branch protection is configured by you in GitHub settings after the first push (I do not create the remote). ADR 0017 lists the rules to set: required CI checks, no force push, no direct push, PR required.

## 8. Tests, AI evaluation, verification

- Unit and property tests (fast-check). Integration tests on real Postgres. Isolation suite. Playwright for web, Maestro for mobile (Phase 7).
- gitleaks, dependency audit, Semgrep, k6, axe.
- Eval set: digital, scanned, short, long, table-heavy, amended. Synthetic first, redacted real only with your permission, kept outside git.
- Proposed targets (calibrate on a baseline): money, dates, parties precision ≥ 0.98 and recall ≥ 0.95; other fields ≥ 0.90; citation correctness ≥ 0.97; groundedness ≥ 0.95; correct "not found" ≥ 0.95; injection successes 0.
- Normal PRs run replay tests on recorded outputs. A PR that changes a prompt, model, schema, chunking or OCR must run the live eval before merge. The live set is small (about 5 synthetic documents, at most about 30 model calls, settings-driven so it fits the free quota) and is rate-limited with retry and backoff. CI blocks merge if the live-eval record for that SHA is missing.
- Document text is untrusted. No tools during extraction, output schema-validated, injection fixtures in the set. Cost and latency per document stored.
- Rattle (Phase 4, 2-day spike): models allocation conservation, carry-forward total, no negative installments, valid transitions, deadline classes. Differential run on ≥1M generated cases plus edge cases against `packages/domain`.
- Wording rule: it proves the Rattle model meets its contracts. The TypeScript is tested against that model, not proved. The spec and the translation are assumed. Assurance table in `docs/assurance.md`. If the spike fails: ADR, then Lean 4 or Dafny models, or fast-check alone.

## 9. Top 10 risks

- 1 Tenant leak: RLS, composite FKs, pooled-connection tests, allowlist review.
- 2 Wrong value approved: verbatim quote check, no model-confidence shortcuts, money/date/party never bulk approved.
- 3 Prompt injection: untrusted fencing, schema validation, no tools, injection evals.
- 4 Bad OCR: page-image review, scanned eval set, swappable vendor.
- 5 Free-tier limits (512 MB RAM, 0.1 CPU, sleep, 500 MB database, no backups, pauses, AI rate limits): per-page resumable jobs, quotas, caching, local worker fallback, scripted backup, documented resume.
- 6 Money bugs: integer paise, append-only ledger, derived shortfall, property tests, model differential.
- 7 Amendment corrupts history: frozen installments, adjustment rows, tests.
- 8 Guardrails bypassed: protected main, CI, blocked-action tests, GitHub plan caveat.
- 9 Privacy and erasure vs append-only data: ids not values in audit log, erasure log replay on restore.
- 10 Scope: thin path first, packages on demand, tasks approved per phase.

## 10. Leave out of v1

- Funder portal, e-signature, Google Sheets sync, multi-currency, regional languages.
- Automatic extend or close, bank feed matching, SSO and SCIM.
- Redis, Kubernetes, microservices, a separate vector database, HNSW before measurements.
- Mobile spreadsheet editing and offline writes, custom report builder.
- Any paid hosting, custom domain, app store release, real MOUs and production use.

## Appendix

The ADR 0007 draft that was here is now `decisions/0007-free-tier-hosting.md`, with your changes applied. Limits are in `docs/free-tier-limits.md`.
