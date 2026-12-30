# Threat model (v1, one page)

Scope: demo deployment on free tiers with synthetic data (ADR 0007). The model also guides what must hold before real data. Style: STRIDE-lite. Each threat points to a mitigation and a test or task.

## Assets

Tenant data (MOUs, extracted terms, payments), credentials and sessions, invitation and reset links, API keys for AI providers, the source repository (public).

## Threats and mitigations

- Tenant data crosses organisations (information disclosure). Mitigation: `organization_id` plus RLS with a non-bypass role, composite foreign keys, narrow pre-org functions (ADR 0009). Tests: P0-12 proof, isolation suite per table and route (Phase 1), CI table introspection.
- Missing or stale org context on a pooled connection. Mitigation: `SET LOCAL` per transaction, empty means zero rows. Test: reused-connection cases in P0-12.
- Role escalation inside an organisation. Mitigation: permission matrix in `packages/domain`, checked in middleware, tested for every route and role (Phase 1).
- One person approving both the financial and the non-financial terms of an MOU (accepted limit for small teams, owner decision 2026-12-30). Mitigation: `mou.activate` requires both approvals to be complete, checked on the server, and the audit log records who did each (Phase 3). Residual: a single Admin can do both approvals.
- Identity API limits accepted for Phase 1 (ADR 0025, pull request B): emails are not verified, so holding an invitation link is the proof of being invited; the sign-up gate compares masked emails and `accept_invitation` the full email; an Admin who creates a reset link can use it; a sign-up with an existing email answers 422, so email existence leaks and only the rate limit holds it back; rate limits are in memory per instance; a reset-link use is claimed (and audited as `reset_link.claimed`) before Better Auth runs and the link is never usable again after the claim, so a `claimed` row with no `used` row means the outcome is unknown (the password may have changed) and an Admin must issue a new link; a sign-up whose email has the same mask as the invited one can create an account but cannot join the organisation. Tested controls: membership checked on every request with no cache, 404 for non-members and 403 for missing permission, last-Admin guard under concurrency, tokens stored as hashes only and never logged, CSRF by Origin for cookie sessions.
- Prompt injection in MOU text (tampering). Mitigation: document text is data, no tools during extraction, schema validation, quote verification, human approval before use (Phase 3). Tests: injection fixtures in the evaluation set.
- Wrong or invented value approved. Mitigation: verbatim quote check on the cited page, conflicts on money, dates and parties always go to a person, those fields are excluded from bulk approve. Tests: evaluation set, review UI tests.
- Malicious uploads (DoS, malware, parser bugs). Mitigation: size and page limits with clear rejection (ADR 0020), magic-byte check, rendering in a separate process with memory limits, per-org quotas. Tests: oversize, corrupt and decompression-bomb fixtures (Phase 2).
- Storage links leak. Mitigation: private buckets, short-lived signed URLs, no public bucket (test in P0-12), signed URL expiry tests.
- Invitation or reset link theft. Mitigation: random 256-bit token, stored hashed, single use, expiring, shown once to an Admin, never logged or sent to error tracking (ADR 0004). Test: log-scan test that no token string appears in logs or the audit log.
- Sign-up without an invitation on a hosted demo, or a bootstrap path reachable over HTTP. Mitigation: the sign-up hook checks the invitation on the server, `accept_invitation` consumes it atomically, the bootstrap script has its own path that HTTP cannot reach, `partnersync_app` has no EXECUTE on `create_organization` on hosted. Tests: P1-06, P1-08.
- Credential stuffing and brute force. Mitigation: rate limits, scrypt hashing, lockout backoff, generic error messages (Phase 1).
- Session theft, CSRF. Mitigation: httpOnly secure cookies, same-origin proxy, CSRF protection, bearer tokens for mobile with revocation, 7 days sliding, all sessions revoked on password change (Phase 1; built in P1-06 and tested in P1-11). The web app (P1-12, ADR 0026, proposed) adds: a same-origin proxy with an exact allowlist, an Origin and Sec-Fetch-Site check on changes, a nonce-based Content-Security-Policy without `'strict-dynamic'`, and tokens kept in the URL fragment and in memory only. Per-visitor rate limits behind the proxy use a shared secret; which hosting platform header supplies the visitor address is unverified.
- Session tokens are stored in plain text by Better Auth (accepted risk, ADR 0004). Mitigation: the tenant role cannot read `ps_auth`, `bearer({ requireSignature: true })` makes a copied database value useless without the secret, sessions expire and are revoked on logout (spike) and password change (planned, P1-06), database credentials stay with the owner. Residual: a leak of both the database and the auth secret. Test: P1-01 spike (local), P1-06 config test, P1-13 hosted check.
- Auth secret weak, shared or stored (ADR 0004). Mitigation: random, at least 32 bytes, different per environment, never in the database or repository, startup refuses a short secret. Test: P1-06.
- Auth library configuration drift (ADR 0004). Mitigation: a configuration test fails if `requireSignature`, hashed `storeIdentifier`, `transaction: true`, cookie cache off or an unset `backgroundTasks.handler` change. Test: P1-06.
- Public password-reset routes create or validate a link for anyone who knows an email. Mitigation: `disabledPaths` for the Better Auth routes, Express blocks `GET /reset-password/:token` before Better Auth, our own endpoint rechecks the single-organisation rule, the token never reaches logs or Referer headers. Tests: P1-06 and P1-09, including a valid token.
- Payment tampering and replay. Mitigation: append-only ledger (UPDATE and DELETE revoked plus trigger), idempotency keys, reversals with reason, audit log (Phase 4).
- Audit log tampering or erasure conflicts. Mitigation: append-only, ids not personal values, erasure log (ADR 0015).
- Supabase Data API exposure. Mitigation: Data API disabled, anon and authenticated roles have no grants, test in P0-12.
- Supply chain (dependencies, CI actions). Mitigation: pinned versions and lockfile, actions pinned by commit SHA, `pnpm audit`, gitleaks, minimal CI permissions.
- Secrets in the public repo. Mitigation: `.gitignore`, gitleaks in CI, pre-push scan before publication, credentials only in `.env` and Actions secrets, never in chat (ADR 0017).
- AI provider data use (free-tier content may be used to improve provider products). Mitigation: synthetic documents only, gate before real data (ADR 0006, 0007).
- Agent guardrails bypassed (a local hook is removed). Mitigation: CI and protected `main` are the backstop, blocked-action test script (ADR 0013).
- Scheduler endpoint abuse. Mitigation: secret header, HMAC, idempotent per slot, rate limit (ADR 0019).

## Out of scope for v1

Funder logins, SSO, real MOU data, physical security, availability guarantees.
