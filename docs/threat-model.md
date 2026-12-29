# Threat model (v1, one page)

Scope: demo deployment on free tiers with synthetic data (ADR 0007). The model also guides what must hold before real data. Style: STRIDE-lite. Each threat points to a mitigation and a test or task.

## Assets

Tenant data (MOUs, extracted terms, payments), credentials and sessions, invitation and reset links, API keys for AI providers, the source repository (public).

## Threats and mitigations

- Tenant data crosses organisations (information disclosure). Mitigation: `organization_id` plus RLS with a non-bypass role, composite foreign keys, narrow pre-org functions (ADR 0009). Tests: P0-12 proof, isolation suite per table and route (Phase 1), CI table introspection.
- Missing or stale org context on a pooled connection. Mitigation: `SET LOCAL` per transaction, empty means zero rows. Test: reused-connection cases in P0-12.
- Role escalation inside an organisation. Mitigation: permission matrix in `packages/domain`, checked in middleware, tested for every route and role (Phase 1).
- Prompt injection in MOU text (tampering). Mitigation: document text is data, no tools during extraction, schema validation, quote verification, human approval before use (Phase 3). Tests: injection fixtures in the evaluation set.
- Wrong or invented value approved. Mitigation: verbatim quote check on the cited page, conflicts on money, dates and parties always go to a person, those fields are excluded from bulk approve. Tests: evaluation set, review UI tests.
- Malicious uploads (DoS, malware, parser bugs). Mitigation: size and page limits with clear rejection (ADR 0020), magic-byte check, rendering in a separate process with memory limits, per-org quotas. Tests: oversize, corrupt and decompression-bomb fixtures (Phase 2).
- Storage links leak. Mitigation: private buckets, short-lived signed URLs, no public bucket (test in P0-12), signed URL expiry tests.
- Invitation or reset link theft. Mitigation: random 256-bit token, stored hashed, single use, expiring, shown once to an Admin, never logged or sent to error tracking (ADR 0004). Test: log-scan test that no token string appears in logs or the audit log.
- Credential stuffing and brute force. Mitigation: rate limits, scrypt hashing, lockout backoff, generic error messages (Phase 1).
- Session theft, CSRF. Mitigation: httpOnly secure cookies, same-origin proxy, CSRF protection, bearer tokens for mobile with revocation (Phase 1).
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
