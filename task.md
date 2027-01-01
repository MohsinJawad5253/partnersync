# task.md

Single source of truth for work. Read it at the start of every session and update it at every status change.

Statuses: `todo`, `building`, `testing`, `verified`, `pushed`, `blocked`.
`verified` is set only after a tester PASS on the exact commit (evidence file `.claude/evidence/<sha>.json`, kept outside git). A later commit that changes only `task.md` is re-run by the tester so the PASS always names HEAD.

Phases 2 to 8 have no tasks here yet. Before each phase starts, the main session proposes small tasks and the owner approves them (owner rule).

## Phase 0: Foundation

### P0-01 Monorepo toolchain

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: pnpm + Turborepo workspace, strict TypeScript, ESLint, Prettier, Vitest, one smoke package (`packages/domain`).
- Acceptance: `pnpm check` (lint, format, typecheck, test, build) passes from a clean install. Node and package versions are pinned.
- Depends on: none
- Evidence: first clean-worktree check FAILED lint (`process is not defined` in tools/*.mjs, introduced by P0-04 and P0-12 scripts). Fixed in a follow-up commit (ESLint Node globals). After the fix `pnpm check` passes in a clean worktree: lint, format, typecheck, 3 tests, build. Local Node 24.24.0 and pnpm 12.31.0 under `.tools/` (gitignored). Checked by the main session only. The tester agent could not be used (see Open notes).
- Commit: 60bd102
- ADR: 0002

### P0-02 CLAUDE.md, task.md, plan, domain notes, ADR template

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: short CLAUDE.md with commands, architecture rules and workflow. This file. `plan.md`. `docs/domain.md` without real names. ADR 0001.
- Acceptance: files exist; task fields match the brief; CLAUDE.md is short; no real organisation names in any tracked file.
- Depends on: none
- Evidence: name and secret scan of all files and history found none (see P0-13).
- Commit: a8ad8ab
- ADR: 0001

### P0-03 Version matrix

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: record versions from registries and engine fields with the reasons for pins.
- Acceptance: ADR 0002 lists pins and the compatibility facts behind them.
- Depends on: none
- Evidence: registry reads 2026-12-29. Found TypeScript 7.1.2 exists but typescript-eslint 8.79.0 supports `<6.1.0`, so TypeScript 6.0.3 is pinned. vitest 5 and pg-boss 12 need Node 22.12 or newer.
- Commit: 55aa567 (ADR 0002 is part of the ADR commit)
- ADR: 0002

### P0-04 Docker Compose twin

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: Postgres 17 with pgvector, an S3-compatible store (SeaweedFS, because MinIO no longer publishes images), Mailpit. A script connects to each.
- Acceptance: containers healthy; `node tools/check-local.mjs` passes; the app role cannot bypass RLS (P0-12 local run).
- Depends on: none
- Evidence: containers healthy; check-local printed PASS for postgres (PostgreSQL 17.12, pgvector present), s3 and mailpit.
- Commit: 1f5bec1
- ADR: 0007, 0021

### P0-05 CI workflow

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: GitHub Actions with pinned action SHAs: checks, RLS proof against a Postgres service, full-history secret scan, dependency audit.
- Acceptance: workflow is valid and runs the same commands as `pnpm check`. Protection rules are set by the owner after the first push.
- Depends on: P0-01, P0-04
- Evidence: CI on GitHub, as reported by the owner: all 4 checks (`lint, types, unit, build`, `rls proof on local Postgres`, `secret scan (full history)`, `dependency audit`) passed on PR 1 and on main after the merge. Before the push, locally: `pnpm audit` found no known vulnerabilities, gitleaks over the whole history found no leaks, YAML parse not run because no YAML tool is installed.
- Commit: 2a88169
- ADR: 0017

### P0-06 Agents

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: builder, tester, shipper in `.claude/agents/` with the fewest tools.
- Acceptance: three files with name, description, tool allowlist; behaviours match ADR 0013.
- Depends on: none
- Evidence: files written. The hook payload carries `agent_type` for subagents (Claude Code docs, read 2026-12-29), which the guard uses.
- Commit: 41f7559
- ADR: 0013

### P0-07 Guard hooks and pre-push check

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: PreToolUse guard (`.claude/hooks/guard.py`), settings, `.githooks/pre-push`, and a block-test script.
- Acceptance: `bash .claude/hooks/test-blocks.sh` passes: pushes by non-shippers, force pushes, pushes to main, deletes, merges, deploys, hook bypass, editing guardrail files, tester editing product code, builder forging evidence, pre-push without matching PASS.
- Depends on: P0-06
- Evidence: 46 of 46 checks pass in the main session. The guard also blocked a real command in this session that contained a forbidden flag inside a heredoc, which showed the hook is live. A side effect was fixed (words inside quotes and heredocs no longer trigger rules).
- Commit: f35b3ae
- ADR: 0013

### P0-08 Threat model

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: one-page STRIDE-lite threat model.
- Acceptance: each threat maps to a mitigation and a test or task.
- Depends on: none
- Evidence: `docs/threat-model.md`.
- Commit: 50107e4
- ADR: 0009, 0015, 0019

### P0-09 Skills search

- Status: pushed (owner approved three skills on 2026-12-29; installed in P0-16; merged to main in PR 1, merge commit 2008590)
- Description: find skills for Next.js, Express, Expo, PostgreSQL, testing, security, accessibility, UI design.
- Acceptance: each candidate has source, installs, purpose and reason; SKILL.md and scripts were read; official publishers preferred; nothing installed without approval and never with `-y`.
- Depends on: none
- Evidence: results and the read-through are in ADR 0016. Three recommended: Supabase Postgres best practices, Vercel web design guidelines, Anthropic frontend design.
- Commit: 23411ed
- ADR: 0016

### P0-10 Initial ADRs

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: ADRs 0002 to 0020, proposed except 0007 (accepted by the owner) and 0001.
- Acceptance: each has status, context, options, decision, consequences.
- Depends on: P0-03
- Evidence: 20 files in `decisions/`. Drizzle and Better Auth findings are from their official docs read on 2026-12-29.
- Commit: 55aa567
- ADR: all

### P0-11 free-tier-limits.md

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: every limit, what happens at the limit, upgrade path, demo-only statement.
- Acceptance: each limit has a source and read date.
- Depends on: none
- Evidence: `docs/free-tier-limits.md`.
- Commit: 78192e7
- ADR: 0007, 0020

### P0-12 Supabase RLS proof

- Status: pushed (hosted proof ALL PASSED, 31 checks, run by the owner on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: prove on a free Supabase project that a custom role without BYPASSRLS can be created, logs in through the pooler, is blocked by RLS including reused connections, that the Data API roles have no grants, and that buckets are private. If it fails, stop and compare Neon.
- Acceptance: the owner runs `node tools/rls-proof/run.mjs supabase --secrets-file <file outside the repo> --cleanup` in a normal terminal (steps in `docs/supabase-proof.md`) and it passes in session and transaction pooler modes, the Postgres major version is 17 like local, and pg-boss (ADR 0008) works through at least one pooler mode. The output is redacted (no URL, password, host or project reference) and the owner pastes it. Hosted values never enter the repository, `.env` or an agent session. After a pass the owner deletes the whole secrets file.
- Depends on: P0-04
- Evidence: **HOSTED PROOF ALL PASSED, 31 checks, on 51b5796**, run by the owner in their own terminal on a free Supabase project (redacted output, pasted by the owner). pg-boss 12.43.0 works through both the session pooler and the transaction pooler. **Named prepared statements failed on the transaction pooler with "already exists", so do not use them there** (Phase 1: the database driver must not use named prepared statements through the transaction pooler). Path to the pass: (a) a rerun of the proof on 51b5796 stopped at the first session-pooler login with `password authentication failed for user "partnersync_app"`, right after the script re-set the role's password; pg-boss through the same session URL worked afterwards, and a later run on the same commit passed all 31 checks. The cause is unconfirmed; a guess is that the pooler still held the old password hash after `alter role ... password` (unverified). If a rerun fails at the first session login, running it again is a reasonable first step (it worked once; not a verified remedy). (b) The FIRST HOSTED RUN FAILED (same setup). All 30 checks before the pg-boss step passed, then the pg-boss step stopped with `must be able to SET ROLE "partnersync_app"`. Cause: two bugs in `tools/rls-proof/run.mjs` that show only when the admin is not a superuser, as on Supabase. (1) `create schema pgboss_proof authorization <role>` needs the admin to be a member of that role; the script now runs `grant <role> to current_user with inherit true, set true` right after creating or altering the role (this syntax needs Postgres 16 or later; local and Supabase are 17). (2) On a rerun, `alter role ... nosuperuser ...` is refused for a non-superuser, so for an existing role the script now runs only `alter role %I with login password %L`; the "role is not powerful" check still verifies the attributes, and `create role` is unchanged. Reproduced and fixed locally with a non-superuser admin on local Postgres 17: the old script fails with the same message; the new script passes for a new role, for an existing role (second run), and with the superuser admin (15 of 15 local). Both bugs are fixed in the script that later passed. Earlier: 2026-12-30: the proof now reads hosted values only from `--secrets-file` (refuses a path inside the repo or a group-readable file), prints everything through a redactor with a unit test, truncates the table between connection modes (a latent bug that would have failed the second hosted mode), checks the server major version, and checks pg-boss 12.43.0 (send, work, complete) through each connection mode. A simulated hosted run (the same local Postgres reached through the `--secrets-file` path, with the secrets file outside the repo) passed 27 of 27 with no secret in the output. Local run against Docker Postgres passed 15 of 15 checks (13 RLS checks plus the Postgres version and pg-boss checks) (role flags, own-org visibility, zero rows with no setting or an empty string on a reused single connection, no leak outside the transaction, WITH CHECK, cannot disable RLS, cannot become postgres).
- Commit: 9ee08f4
- ADR: 0007, 0009

### P0-13 Publication gate (public repository)

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: before the first push, scan all files and the full history for secrets, personal data and real organisation names, and show the owner the scan result and the file list.
- Acceptance: private context file is outside the repo and gitignored and in no reachable commit; scan clean; owner has seen the result; no push without the owner's yes.
- Depends on: P0-02
- Evidence: gitleaks (git mode, 12 commits) found no leaks. Pattern search for real names, personal names, local paths and email addresses found none in files or history diffs, except the author identity in commit metadata: every commit carries the owner's personal email address. Decision needed (see report).
- Commit: n/a (no code)
- ADR: 0017

### P0-14 Guard hardening and MCP coverage

- Status: pushed (accepted under the ADR 0023 criteria after FAILs on 251d9c3, 436f150, ab65143 and 6967fb6; S1 to S9 and N1 to N11 are documented limits; tester PASS on 51b5796; merged in PR 1, merge commit 2008590)
- Third FAIL (ab65143), 13 gaps, everything else green: MultiEdit tool name not handled (F1); symlinks not resolved (F2); `git log/show/diff --output=` writes files (F3); `docker run` with a writable bind mount (F4); macOS `security` keychain commands (F5); a glob in a directory name (F6); `wget -O` and awk redirects into protected paths (F7); the tester's test-path rule overlaps protected folders, for example `.claude/skills/tests/` (F8); `git am`, `git worktree add` into `.claude` (F9); `csh -c`, `xcrun`, `vim -c` (F10); `docker exec` and `docker inspect` print container environments (F11); `xargs -n1 git <<< push` (F12); `expo publish`, `git bundle` (F13). Each round fixed the findings of the round before and the new ones were less severe.
- Description: shell-aware guard (quotes, `bash -c`, `eval`, heredocs, here-strings, `git -C/-c`, prefixes, chaining, substitution, variables; unsure means block), MCP tool rules, `docs/guardrails.md` stating it is a guardrail and protected main plus CI is the control, CLAUDE.md no-guesswork rule.
- Acceptance (ADR 0023, rewritten 2026-12-30): the cases listed in `docs/guardrails.md` and `test-blocks.sh` are blocked and harmless text passes; the known limits (including S1 to S9 and N1 to N11) are documented with impact and the real control that covers each; the guard catches accidents and is not a security boundary. The real controls: no real secrets where agents run, `main` protected before any agent holds a GitHub token, CI as the deciding check, the owner's review and merge. The earlier stop rule is withdrawn.
- Depends on: P0-06, P0-07
- Evidence: first tester run on 251d9c3 returned FAIL (undocumented bypasses, path-normalisation bug, Read/Grep/Glob and MCP not hooked, `.env` globs). Fixed in the main session (builders cannot edit hooks by design). Second tester run (436f150) also FAILED (case-insensitive paths, stdin and function forms, wrapper options, `.env` readers, identity changes, writes inside the repository's hidden git folder). Round 3 fixes: 697 cases pass; the pre-push hook now checks commit identities. Remaining long-tail bypass classes are documented in `docs/guardrails.md` for the owner to accept. The third (ab65143) and fourth (6967fb6) runs also FAILED. On 2026-12-30 the owner accepted S1 to S9 and N1 to N11 as documented limits and ended guard work (ADR 0023); under the rewritten criteria the tester returned PASS (see P0-17).
- ADR: 0013, 0022

### P0-15 Commit identity and publication re-scan

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: history rewritten to the owner's GitHub noreply address (author and committer), repo git config set, local username scrubbed from history, backup kept outside the repo, scan repeated.
- Acceptance: the old personal address and local username appear in no commit, file or ref; gitleaks clean; no real names; context file in no object.
- Depends on: P0-13
- Evidence: scans clean on 2026-12-29 (main session). Commit names still show the display name `MOHSIN-JAWADWALA`; the owner has not asked to change it.
- ADR: 0017

### P0-16 MCP assessment and approved skills

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: assessment of five MCP servers from official sources (nothing installed), three approved skills installed from reviewed, pinned local copies with a hash manifest, ADR index table.
- Acceptance: ADR 0022 and 0016 record sources, permissions, cost and pins; `.claude/skills/MANIFEST.sha256` matches the files; agents cannot edit skills.
- Depends on: P0-09, P0-14
- Evidence: manifest written; guard tests cover skill and `.mcp.json` edits.
- ADR: 0016, 0022

### P0-19 ADRs follow the ADR 0001 format

- Status: pushed (tester PASS on 51b5796; merged to main in PR 1, merge commit 2008590)
- Description: tester finding F11: add missing Context, Options, Decision and Consequences headings to proposed ADRs without changing any decision.
- Acceptance: every ADR from 0002 to 0023, proposed or accepted, has the four headings; no decision changed.
- Depends on: P0-10
- Evidence: done by the builder agent (commit c9c0cc1); grep of headings clean.
- Commit: c9c0cc1
- ADR: 0001

### P0-17 Independent tester run

- Status: pushed (FAIL on 251d9c3, 436f150, ab65143, 6967fb6 and 12e5765, all fixed or accepted; PASS on c1c1dff and on 51b5796; merged in PR 1, merge commit 2008590)
- Description: the tester agent verifies the exact final commit in a clean worktree. Confirm the builder, tester and shipper load and each one's restrictions hold.
- Acceptance: tester PASS evidence for HEAD; each agent's restriction demonstrated.
- Depends on: P0-01 to P0-16
- Evidence: tester PASS on c1c1dffa88d09518ed06760d4a2d12a6efab1530 and on 51b57965e1e7b62a01b3f6cd8464eff7fd21685e (evidence files in `.claude/evidence/`, local and gitignored, a workflow aid; CI on GitHub decided). Earlier FAILs are listed in the status line. The follow-up docs commit on `docs/phase-0-results` has its own tester run.

### P0-18 First push, CI and branch protection

- Status: pushed (reported by the owner: CI green on PR 1 and on main, direct push to main rejected with GH006; PR 1 merged, merge commit 2008590)
- Description (the original plan; what was actually done is in the Record at the top of `docs/first-push.md`, and no shipper session was used) (order matters, `docs/first-push.md`): a) the owner creates the empty public repo and a fine-grained token for that repo only (Contents and Pull requests read and write, Metadata read, Workflows read and write, no Administration); b) with no agent running, the owner pushes `main` once from their own terminal with the token and the keychain helper switched off; c) the owner protects `main` immediately (PR required, no approvals, no force pushes, no deletions, no bypassing); d) the owner starts a separate Claude Code session with `GH_TOKEN` set only there, in which only the shipper runs; e) after CI's first run the owner adds the four required checks; f) the owner confirms a direct push to `main` is rejected, then reviews and merges the PR in the browser.
- Acceptance: CI green on GitHub and a direct push to `main` is rejected.
- Depends on: P0-17
- Evidence: reported by the owner: all four CI checks passed on PR 1 and on main (P0-05); a direct push to `main` was rejected by GitHub with `GH006` (protected branch); PR 1 was merged, merge commit 2008590. The owner pushed both branches from their own terminal; no shipper session and no `gh` were used; the token is deleted. See the Record in `docs/first-push.md`. The tester has no GitHub access, so none of this was verified by the tester.
- ADR: 0017

## Phase 1: Identity (tasks approved by the owner on 2026-12-30, with changes)

Three pull requests, each after the owner's approval. PR A: P1-01 to P1-04. PR B: P1-05 to P1-10. PR C: P1-11, P1-12 and P1-14, after the owner runs P1-13. Phase exit: two organizations cannot see each other's data by any route, pooled-connection tests pass, the allowlist check works. Owner answers: first organization and Admin come from a bootstrap script run by the owner; on hosted, sign-up needs a valid invitation enforced on the server and `partnersync_app` has no EXECUTE on `create_organization`; no deploy in Phase 1; invitation email match is case-insensitive and emails are not verified, so having the link is the real proof (documented, and the email is masked in the invitation preview); sessions last 7 days sliding for web and bearer, mobile length is decided in the mobile phase, all sessions are revoked on password change; failed sign-ins are logged in the app log without emails, passwords or tokens.

### P1-01 Auth and RLS spike (ADR 0004)

- Status: verified (tester PASS on cb8224dedddea727e08677ce2e5758cfc0214edf, second run; the first run on 9d632e8 failed on four imprecise sentences in FINDINGS.md, fixed). Accepted by the owner on 2026-12-30: ADR 0004 accepted with five conditions. Proven on the local twin only; the hosted check is P1-13.
- Description: throwaway code in `spikes/auth-rls/`, never imported by `apps/` or `packages/`. Time limit: one working day, hard stop at 6 hours of work. Choose the PgBouncer image here, pinned by digest, because the spike needs it.
- Acceptance (pass only if all hold):
  1. Better Auth runs as a role `partnersync_auth` with no CREATE right, in schema `ps_auth`, from reviewed SQL (output of `generate`), not from its own migrate step.
  2. Email and password sign-up and sign-in work with no email provider.
  3. The bearer token comes from the `set-auth-token` header, authenticates an Express 5 route through `auth.api.getSession`, and stops working after revocation.
  4. `requestPasswordReset` calls our `sendResetPassword`, we capture the token, and `resetPassword` finishes the reset.
  5. The tenant role `partnersync_app` cannot read anything in `ps_auth` (permission denied).
  6. Everything above works through a local PgBouncer in transaction mode with prepared statements off, and no token appears in logs.
- Also check and report (a finding, not a pass condition unless it breaks a rule above): whether Better Auth stores session and reset tokens in plain text and can hash them; whether revocation is immediate (no cookie cache); whether the public reset route can be disabled; whether sign-up can be gated by an invitation; whether `sendResetPassword` can hand the token back within the same request.
- If it fails: one hour to fix. If it still fails, stop and bring the owner options with trade-offs: the auth pool on the session pooler, Supabase Auth on the free plan, or our own implementation. None is started without approval.
- Depends on: none
- Tests: the acceptance list is the test (a script in the spike folder); evidence is the redacted output.
- Risks: young library, no pooler guidance in its docs, tokens stored in plain text.
- ADR: 0004 (accepted or superseded at P1-14)
- PgBouncer image (chosen here): `edoburu/pgbouncer@sha256:60da975e9d47dd4785df5f855ee803dd54a185cc9509a6c81497b18756cabc08`, PgBouncer 1.26.2, linux/arm64 and linux/amd64 (checked with `docker buildx imagetools inspect`). The PgBouncer project publishes no image (pgbouncer.org downloads page, read 2026-12-30) and the free Bitnami image is gone (Docker Hub page). Third-party image, MIT repository licence; the digest pin is the control (ADR 0021). Runs as the `postgres` user in the container (Dockerfile; not checked at runtime). On the Compose network it must reach Postgres as `postgres:5432`; `host.docker.internal` failed.
- Evidence: `node run.mjs` in `spikes/auth-rls/` printed PASS for items 1 to 6 and exited 0, twice in a row from a clean state (main session, 2026-12-30). Findings a to h are in `spikes/auth-rls/FINDINGS.md` (plain-text session token, `requireSignature`, hashed reset token, `disabledPaths`, invitation hook, token returned in the same request, no named statements, install and CLI notes).

### P1-02 Database foundation: roles, migrations, driver wrapper, pooler twin

- Status: verified (tester PASS on a1eef254e6be0830ce1c98d5526d267bed35898f for every command, and a docs-only recheck PASS on 10382cca64bd1f23187a31fe78581d7f90b9c473; merged as pull request 3, merge commit 9887ed7, and all 4 CI checks passed on the pull request and on main, including the pooler start and `pnpm test:db` in the `database` job on GitHub)
- Description: roles (migration, `partnersync_auth`, `partnersync_app`, non-login `partnersync_definer`), `packages/db` with hand-written SQL migrations, the only `pg` import, a `withOrg` transaction helper, PgBouncer in Compose (image from P1-01, pinned by digest).
- Acceptance: migrations run locally and in CI as a non-superuser role with CREATEROLE, to match Supabase; tests cover role creation, SET ROLE, function ownership and a second run on an existing database; `pnpm check` and the RLS proof still pass; a named statement fails through the pooler twin and our wrapper never sends one.
  - The pinned PgBouncer image is used for local and CI only, never hosted (Supabase has its own pooler).
  - Strict pooler checks replace the two weak spike checks: the exact SQLSTATE of each failure is asserted (named prepared statement, wrong password), and the test proves that traffic really goes through the pooler with PgBouncer's admin console (`SHOW CLIENTS` and `SHOW POOLS` list the test's own connection only while it is pooled) and by backend multiplexing (12 clients, at most the pool size of backends). The client address is only logged, because in CI the pooler runs with `--network host` and the pooled and direct addresses may be the same.
  - Database tests live in `*.db.test.ts` files, run with `pnpm test:db` and in the CI `database` job. `pnpm check` stays free of Docker.
- Depends on: P1-01 pass
- Risks: image trust, extra CI minutes. The CI change was untested until pull request 3 ran it; it passed there on GitHub (`--network host` on the Linux runner included).
- Built: `packages/db` (wrapper, migration runner, CLI, `0001_roles_and_schemas.sql`), `tools/db-dev/setup.mjs`, `test:db` wiring, ESLint rules for `pg` and `.prepare()` with `tools/lint-rules.test.mjs`. Observed SQLSTATEs through the pooler twin: named statement on another backend `26000`; wrong password through PgBouncer `08P01` ("SASL authentication failed", Postgres direct gives `28P01`).

### P1-03 Identity schema, RLS and functions

- Status: verified (built on 3acaa9a, 2165ea4, 3f57323 and, for migration 0005 and its tests, f80c143; ADR 0024 function list committed first in db591f8; `pnpm test:db` (151 tests across 10 files) and `pnpm check` pass locally; the owner accepted ADR 0024 on 2026-12-30; tester PASS as for P1-02; merged in pull request 3 (9887ed7) with all 4 CI checks green)
- Description: organizations, memberships (one role per organization), invitations (token hash only), reset-link metadata, the allowlist for Better Auth tables, and the narrow functions of ADR 0009.
- Acceptance:
  - Every tenant table has `organization_id`, FORCE RLS and a policy; CI introspection fails otherwise unless the table is in `rls-allowlist.json` (CODEOWNERS asks for the owner's review; advisory).
  - `accept_invitation(token_hash, user_id)` takes no email parameter. It reads the user's email inside the function from `ps_auth."user"` by `user_id` and compares it, lower-cased, with the invited email. `partnersync_definer` gets column privileges only (SELECT on the id, email and name columns it needs), never whole tables.
  - A narrow function lists member names and emails for one organization, after checking that the caller belongs to it.
  - Policies for `partnersync_definer` can see across organizations, so every function is tested with another organization's ids. CI fails if a function has no fixed `search_path` or is executable by PUBLIC.
  - On hosted, `partnersync_app` has no EXECUTE on `create_organization`. A local setup step grants it for development only; the tests cover both configurations.
  - Before any function is written, each one is listed in ADR 0024 with its inputs, what it returns, who may execute it and which tables it touches. The owner's review of that list is part of the pull request.
  - The `audit_log` table, its revokes and its append-only triggers are created here because the functions write audit rows. P1-10 then adds the read side and the remaining event tests.
- Depends on: P1-02
- Tests: introspection, per-function tests with foreign ids, reused-connection tests.
- Risks: function mistakes are the largest isolation risk.
- ADR: 0024 (the function list is written first, in this task; P1-14 only completes it)
- Evidence (builder report; a full tester run on a1eef25 passed every command, a database probe of 109 checks included): migrations 0002 to 0005 run as the non-superuser migrator and a second run applies nothing (the main session also rehearsed the `database` job steps against a new empty Postgres container on a Mac: first apply of 0001 to 0005 through the CLI, a second run applying nothing, 151 tests; the tester did not repeat this, and the same steps then passed on GitHub in pull request 3); RLS, grants, constraints, `audit_log` append-only and every function tested with another organisation's ids; concurrency tests for `accept_invitation`; `checkRlsInventory` and `checkFunctionInventory` pass on the migrated database and have negative tests; `.github/CODEOWNERS` added for `rls-allowlist.json` (it requests the owner's review; whether it blocks a merge depends on the branch protection rule). Details and the order of the `accept_invitation` checks are in ADR 0024.

### P1-04 Roles and permission matrix (`packages/domain`, pure)

- Status: verified (built on c9a711a and 5534ac1; 60 domain tests and 3 database tests pass locally; the owner approved the matrix on 2026-12-30 with the change that Viewer has no `report.export`; tester PASS as for P1-02; merged in pull request 3 (9887ed7) with all 4 CI checks green)
- Description: Admin, Program Manager, Finance, Viewer, with a rule per named action. No I/O, no clock.
- Acceptance: unit tests for every role and action; an unknown action is denied; the role list equals the roles allowed by the database check constraint (a test in `packages/db`). The owner approved the matrix on 2026-12-30 with changes. The identity actions are final for Phase 1; the MOU, funder, project, finance, obligation, alert, dashboard, report, search and privacy actions are provisional and are shown again in the phase that builds them. The matrix and its rules are in `docs/permission-matrix.md` (generated table, checked by a test).
- Depends on: none

### P1-05 `apps/api` skeleton

- Status: verified (tester PASS on 329d6a5 after a FAIL on 87c0a77 for the gitleaks result and one sentence, both fixed; merged as PR 4, c4eda9a, all 4 CI checks green on the PR and on main; built on a7f2c59: `apps/api`, `packages/contracts`, config, logger with redaction, request id, error shape, declared routes with a coverage test, CSRF by Origin, in-memory rate limiter, OpenAPI)
- Description: Express 5, typed config, Zod validation, OpenAPI from the same schemas, request id, error shape, a logger that redacts tokens, cookies and emails.
- Acceptance: health route, 404 and error tests, a log-scan test that no token string appears.
- Depends on: P1-02

### P1-06 Auth integration

- Status: verified (tester PASS on 329d6a5, merged as PR 4, c4eda9a, all 4 CI checks green; built on 14869ec: Better Auth 1.7.32 with the ADR 0004 conditions asserted by tests, five HTTP auth endpoints behind a deny-by-default gate, invitation-gated sign-up with a masked-email comparison, bootstrap script, password change revokes all sessions)
- Description: Better Auth mounted before body parsing; cookie or bearer sessions, 7 days sliding; all sessions revoked on password change; explicit CSRF and `trustedOrigins`; rate limits on sign-in; failed sign-ins logged without emails, passwords or tokens. On hosted, sign-up requires a valid invitation, enforced on the server.
- Acceptance: sign-up (open locally, invitation-gated on hosted, tested both ways), sign-in, sign-out, bearer revoke, expired session, wrong password (generic error), rate-limit tests.
  - ADR 0004 conditions: a configuration test fails if `bearer({ requireSignature: true })`, `verification.storeIdentifier: "hashed"`, `database.transaction: true`, cookie cache off or an unset `advanced.backgroundTasks.handler` change. The auth secret must be at least 32 random bytes or the application refuses to start, and it is never read from the database or the repository.
  - `disabledPaths` switches off `/request-password-reset` and `/reset-password`. Express blocks `GET /reset-password/:token` before Better Auth sees it; tested with a valid token. No token in server logs.
  - The bootstrap script has its own explicit path past the sign-up gate; a test shows HTTP cannot reach it (no header, body or query value opens the gate).
  - The committed Better Auth SQL equals the CLI `generate` output for the final configuration.
- Depends on: P1-01, P1-05

### P1-07 Organizations and members

- Status: verified (tester PASS on 329d6a5, merged as PR 4, c4eda9a, all 4 CI checks green; built on 218dffe with migration 0006 and fixed on d3c9591: six routes, race-safe last-Admin guard, pending invitations and open reset links of a removed or demoted Admin cancelled with audit rows, one `reset_link.cancelled` row per open link of a removed member)
- Description: endpoints for me, my organizations, list members, change role and remove member. The organization comes from the request header only (no switch endpoint; switching is a client action).
- Acceptance: another organization's ids return 404; removal and role changes take effect on the next request; two simultaneous requests cannot remove or demote the last two Admins (concurrency test).
  - Removing or demoting an Admin revokes the pending invitations that person created, in the same transaction, with audit rows. Tested.
  - `list_org_members` only checks membership, so the API must enforce `member.list` itself. Tested: a Program Manager, a Finance user and a Viewer are refused.
- Depends on: P1-03, P1-04, P1-06

### P1-08 Invitations

- Status: verified (tester PASS on 329d6a5, merged as PR 4, c4eda9a, all 4 CI checks green; built on 051ff00, no migration: create, list, revoke, preview, accept; `already_accepted` re-checks the membership; full flow test over HTTP)
- Description: an Admin creates, lists and revokes invitations. Token is 256-bit random, only its hash is stored, single use, 7-day expiry, shown once. Preview masks the invited email. Preview and accept are rate-limited.
- Acceptance: expired, reused, revoked, wrong-email (case-insensitive) and already-member cases; two simultaneous accepts of one invitation (one wins); token never logged; the "emails are not verified, the link is the proof" limit is documented. The sign-up hook only checks that the invitation is valid and matches the email; `accept_invitation` consumes it. Test: sign-up succeeds, acceptance fails (for example the invitation was revoked in between), and the person can sign in and retry.
  - `already_accepted` never grants access by itself: someone who was removed from an organization and reopens an old link must still get 404 for that organization (the API checks the current membership with `get_membership`). Tested.
- Depends on: P1-07

### P1-09 Admin reset links (no email)

- Status: verified (tester PASS on 329d6a5, merged as PR 4, c4eda9a, all 4 CI checks green; built on 9e47ab2 with migration 0007 and fixed on 7ea8a09: create and use routes, token bound by hash, use claims first and fails closed (`reset_link.claimed`, then `reset_link.used` or `reset_link.failed`; a claimed row with no used row means the outcome is unknown), cancellation when the person joins another organisation and when the creator is removed or demoted)
- Description: an Admin requests a reset for a member who belongs to no other organization. Prefer returning the link once in the response and storing only metadata. If the token must be stored, the task explains why and where the encryption key lives.
- Acceptance: the single-organization rule is rechecked when the link is used; open links are cancelled when the person joins another organization; the public reset route never creates a usable link; a refusal does not reveal that the person belongs to another organization; every link created is audited; no token in logs or audit.
- ADR 0004 conditions: our own reset page and endpoint do these rechecks; the token never reaches server logs or Referer headers (no-referrer on the page; tested).
- Known limit (documented): an Admin could use the link themselves.
- Depends on: P1-07, P1-06

### P1-10 Audit log

- Status: verified (tester PASS on 329d6a5, merged as PR 4, c4eda9a, all 4 CI checks green; built on c3d17a7: `writeAudit` helper with a closed catalogue and personal-data checks, `GET /v1/audit-log` with cursor paging)
- Description: append-only (UPDATE and DELETE revoked, a raising trigger, a statement trigger for TRUNCATE). Before and after values for non-personal fields only (ADR 0015). Records membership, role, invitation and reset-link events.
- Acceptance: update, delete and truncate fail. The table and its triggers are created in P1-03; this task adds the read endpoint and event coverage for roles, invitations and reset links.
- Depends on: P1-03

### P1-11 Isolation suite and bearer tests

- Status: testing (built on 597e4db: table registry and probes read from the catalogue, route registry read from the declared routes and OpenAPI, both with meta-tests that fail naming a missing route or table; organisations alternated over reused connections direct and through PgBouncer, after errors and rollbacks; bearer issue, extend, expire, revoke; no isolation bug found; tester: full run on 00d725b green on every check (FAIL only for two documentation claims, fixed), docs-only recheck PASS on d588f21, and a last docs-only recheck on the final commit of pull request C; stays `testing` until CI passes on GitHub)
- Description: two organizations, every route and table, other organization's ids give 404, pooled-connection reuse, bearer issue, session extension and revoke.
- Depends on: P1-07 to P1-10 (this is the phase exit test)

### P1-12 Minimal web

- Status: testing (built on 2f6b24e, 060ff08, 5b761ea, 219022c, b2c0351, 006f718, 93288c0: apps/web with a same-origin proxy, nonce CSP, fragment tokens, organisation switcher with state clearing, members, invitations, audit log; browser suite `pnpm test:e2e` 71 passed, 1 skipped, local only and not in CI; ADR 0026 accepted with a condition; tester: full run on 00d725b green on every check including `pnpm test:e2e` (FAIL only for two documentation claims, fixed), docs-only recheck PASS on d588f21, and a last docs-only recheck on the final commit of pull request C; stays `testing` until CI passes on GitHub)
- Description: `apps/web` (no business logic): sign-in, sign-up with invitation, organization selection, members and invitations pages, same-origin proxy.
- Acceptance: two browsers, two organizations, the other organization's ids give 404.
- Depends on: P1-06 to P1-08

### P1-13 Hosted check (run by the owner)

- Status: verified. Script built on 1774c60, rehearsed locally (a failed run followed by a rerun, a refusal on unknown data, session and transaction PgBouncer), then run by the owner on Supabase on d588f212d1ff46007e51ec1060bb940f4785c44b (result reported on 2027-01-01): `ALL PASSED`, 97 checks, run `8e684a7e`, Postgres 17.12, through the session pooler and the transaction pooler. The cleanup left 0 made-up people and 0 memberships; the secrets file was deleted.
- Evidence: all 7 migrations applied as the non-superuser admin and a second run applied nothing. The app role's old password was refused with 28P01 and the new auth role's first login with XX000; in both cases the script set the password from the secrets file and the login then worked. What the run settled and what it did not is in `docs/identity-proof.md` ("What the hosted run settled", "Still unverified"). Not tested on the hosted project: reset links, password change, the sliding expiry, the refusal rule against existing data, a rerun after a failed hosted run.
- Description: the proof script gets an identity smoke test through both poolers (auth and tenant roles, sign-in, `withOrg`). Same method as before: secrets file outside the repo, agent sessions closed, whole file deleted after a pass.
- Depends on: P1-11
- Needs: the owner.

### P1-14 Close-out

- Status: testing (documentation only, built on top of d588f21; the owner approved P1-14 on 2027-01-01 after the P1-13 result). Done in this task: P1-13 verified; ADR 0026 accepted with the owner's condition; the hosted facts in ADR 0004, ADR 0024, `docs/identity-proof.md`, `docs/threat-model.md`, `apps/api/README.md` and the spike findings updated to claim only what the hosted run tested; the owner's decisions recorded; the exit criteria checked below. ADR 0004 and ADR 0024 were accepted earlier: they keep their decisions and got dated notes at their ends. The task becomes `verified` after a tester PASS on the final commit and CI on GitHub (the owner pushes).
- Description: ADR 0024 (identity data model and function list), ADR 0004 accepted or superseded, threat model, task.md, tester PASS, PR and CI.
- Depends on: P1-12, P1-13
- Owner decisions of 2027-01-01 recorded here: `@axe-core/playwright` and `axe-core` (MPL-2.0) are approved as dev-only, unmodified test dependencies; removing `'strict-dynamic'` from the CSP is approved; ADR 0026 is accepted on the condition that, before any deployment, the host's official documentation confirms which header carries the visitor address and that visitors cannot forge it (until then `CLIENT_IP_SOURCE=socket`); the browser suite in CI is a task for the start of Phase 2 (below); before any public demo, start from a fresh Supabase project, because the P1-13 cleanup keeps organisations, invitations and audit rows.

Phase 1 exit criteria (`plan.md` section 5, Phase 1; `task.md` Phase 1 introduction), checked one by one:

| Criterion                                                                             | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                | Status                                                                                                               |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Two organisations cannot see each other's data by any route                           | P1-11: `apps/api/src/isolation/routes.db.test.ts` (every org route, other organisation's ids give the same 404 as an unknown id, direct and through PgBouncer) and `route-meta.test.ts` (a new route without a case fails); `packages/db/src/isolation.db.test.ts` (every table read, change, delete, insert); hosted P1-13 (two organisations through both Supabase poolers); the full tester run on 00d725b including mutation checks | Met locally and on the hosted project. Not yet run by CI on GitHub for pull request C                                |
| Pooled-connection tests pass                                                          | `packages/db/src/pool-reuse.db.test.ts` and `apps/api/src/isolation/pool-reuse.db.test.ts` (hundreds of alternations on a pool of one connection, after errors and rollbacks, through PgBouncer); P1-13 (30 switches on a pool of one through the session and the transaction pooler of Supabase); the CI `database` job rehearsed locally with `pnpm test:db` (db 229, api 603 tests)                                                  | Met locally and hosted. Not yet run by CI on GitHub for pull request C                                               |
| The allowlist check works                                                             | `packages/db/src/inventory.ts` with `rls-allowlist.json`, tests in `inventory.test.ts` and `inventory.db.test.ts`; the isolation suite fails by name on a table with no case or outside the allowlist (the builder's negative tests and the tester's scratch-table mutation check); P1-13 runs the same two inventory checks against the hosted project                                                                                 | Met locally and hosted. Not yet run by CI on GitHub for pull request C                                               |
| Organisations, memberships, invitations, roles, sessions on web                       | P1-05 to P1-10 (merged as PR 4, CI green), P1-12 (`apps/web`, `pnpm test:e2e`: 71 passed, 1 skipped, in Brave only)                                                                                                                                                                                                                                                                                                                     | Met. The browser suite is local only and not in CI (Phase 2 start task)                                              |
| Bearer-token auth proven by API tests only (`plan.md`: bearer token, refresh, revoke) | `apps/api/src/isolation/bearer.db.test.ts` and `apps/api/src/auth/auth.http.db.test.ts`: issue, extend (7 days sliding), expire, revoke on sign-out and on password change, tampered or unsigned tokens refused                                                                                                                                                                                                                         | Met, with one wording note: "refresh" is the sliding extension of the same token; there is no separate refresh token |
| RLS with the pre-org functions                                                        | ADR 0024 (six SECURITY DEFINER functions, none added since), `packages/db/src/identity-functions.db.test.ts`, CI function inventory; hosted P1-13 (the app role may execute five, not `create_organization`)                                                                                                                                                                                                                            | Met locally and hosted                                                                                               |
| Audit log                                                                             | P1-10; `audit_log` is append-only for every role (migration 0005); hosted P1-13                                                                                                                                                                                                                                                                                                                                                         | Met. Reads and changes are audited in the same transaction                                                           |
| Isolation suite                                                                       | P1-11                                                                                                                                                                                                                                                                                                                                                                                                                                   | Met (see the first row)                                                                                              |
| No Expo app, no deploy in Phase 1                                                     | Nothing in `apps/` but `api` and `web`; nothing was deployed (the only hosted thing used is the owner's free Supabase test project)                                                                                                                                                                                                                                                                                                     | Met                                                                                                                  |

Not met or only partly met, for the owner: (1) CI on GitHub has not run on the commits of pull request C yet; P1-11 and P1-12 stay `testing` until it does. (2) The browser suite does not run in CI and ran in Brave only; no Firefox, Safari, real phone or screen reader. (3) The hosted run did not test reset links, password change, the sliding expiry, the refusal rule against existing data, or a rerun after a failed hosted run. (4) Which hosting header carries the visitor address is unverified (ADR 0026 condition). (5) Sign-up cookie session signing has no test of its own (ADR 0004).

## Standing acceptance rules for later phases (owner, 2026-12-30)

Every later task that touches these areas carries the rules in its own acceptance criteria and tests them with each role. The rules are also in `docs/permission-matrix.md`.

1. Finance data: a Viewer may see terms written in an MOU, including agreed amounts, but not invoices, payments, balances or write-offs. Dashboards, reports, alerts and search filter by `finance.view` on the server. A page permission alone never grants finance data.
2. `mou.activate` requires both the financial and the non-financial approvals to be complete, checked on the server (Phase 3).
3. One Admin may do both approvals. This is an accepted limit for small teams, and the audit log records who did each.
4. The identity actions of the permission matrix are final for Phase 1. The MOU, funder, project, finance, obligation, alert, dashboard, report, search and privacy actions are provisional: they are shown to the owner again in the phase that builds them.

## Open notes

- Decisions of 2026-12-30: ADRs 0002, 0003, 0005, 0006, 0010, 0012, 0013, 0014, 0016, 0017, 0018, 0019, 0020 and 0022 accepted; 0015 (audit log keeps before and after values for non-personal fields), 0021 (images pinned by digest) and 0023 (rewritten) accepted with changes. Held as proposed: 0004 until the Phase 1 auth and RLS spike passes (superseded: ADR 0004 accepted on 2026-12-30), 0008 until pg-boss works through a Supabase pooler mode (hosted proof), 0009 until the hosted proof passes, 0011 until the owner approves the worked examples.
- Hosted secrets live outside the repository (`docs/supabase-proof.md`). The repo's `.env` holds only throwaway local values. Agents never receive hosted database URLs; the owner types hosted values into the Render and Vercel dashboards.
- `docs/sandbox-proposal.md` holds the Claude Code sandbox and permission-rule proposal. It is not applied; the owner decides.

- After a hosted proof passes, the owner deletes the whole secrets file outside the repo (`docs/supabase-proof.md`), and closes all agent sessions before creating it. No production or admin credentials go into the environment the agents run in.
- Phase 7 starts by re-checking Expo Go on a real iPhone against Expo's own docs (they say a paid Apple Developer subscription is needed), which takes priority over the article the owner cited.
- No MCP server is installed. Each is proposed when its phase needs it (ADR 0022).

- History was rewritten once (before any push) so every author and committer is the owner's GitHub noreply address. Old SHAs no longer exist; task.md hashes were remapped. No tester evidence existed, so none was discarded. A backup of the old history is outside the repo.

- The three agents loaded in later sessions and the tester ran many times on exact commits (see P0-17). The builder's and shipper's restrictions were checked through the guard's JSON interface and the tester's probes, not in live builder or shipper sessions: auto mode refused the first probing launch.

- ADR 0021 records why SeaweedFS replaced MinIO in the local stack.
- Phase 0 is done: the four CI checks are green on GitHub (PR 1 and main) and a direct push to `main` was rejected (GH006, protected branch), both as reported by the owner. PR 1 was merged by the owner, merge commit 2008590. The owner pushed both branches from their own terminal; no shipper session and no `gh` were used, and the token is deleted (`docs/first-push.md`).
- Decision after the hosted proof: the owner accepted ADR 0008 (queue) and ADR 0009 (RLS). ADR 0004 (auth) and ADR 0011 (ledger) stay proposed (superseded for ADR 0004: ADR 0004 accepted on 2026-12-30).
- Phase 1 note from the hosted proof: no named prepared statements through the Supabase transaction pooler. pg-boss works through both poolers.
- The sandbox trial (`docs/sandbox-proposal.md`) is to be done once, for one hour at most, after Phase 0 is merged. It has not been done; it waits for the owner's go.
- Phase 1 tasks were approved by the owner on 2026-12-30 with changes (see the Phase 1 section). P1-01 to P1-04 are verified; pull request A was merged as PR 3 (merge commit 9887ed7) with all 4 CI checks green. The owner approved P1-05 to P1-10 for pull request B (branch `phase-1/identity-api`, order P1-05, P1-06, P1-10, P1-07, P1-08, P1-09); pull request B was merged as PR 4 (merge commit c4eda9a) with all 4 CI checks green and the owner accepted ADR 0025. The owner then approved P1-11, P1-12 and building the P1-13 script for pull request C (branch `phase-1/identity-web`). P1-14 waits for the owner's P1-13 result from the hosted project.
- Phase 2 onward: tasks not yet defined. They are proposed and approved by the owner before each phase. Fixed starting items decided by the owner on 2027-01-01: (1) the first Phase 2 task list includes running the browser suite (`pnpm test:e2e`, `apps/web/e2e/`) in CI: that is a new CI job, it needs a decision on how the runner gets a browser (Playwright's own download or a system browser), and it needs the owner's approval before anything is added to `.github/`; (2) before any public demo, start from a fresh Supabase project, because the P1-13 cleanup keeps organisations, invitations and audit rows; (3) before any deployment of the web app, confirm the host's visitor-address header from its official documentation (ADR 0026 condition).
