# task.md

Single source of truth for work. Read it at the start of every session and update it at every status change.

Statuses: `todo`, `building`, `testing`, `verified`, `pushed`, `blocked`.
`verified` is set only after a tester PASS on the exact commit (evidence file `.claude/evidence/<sha>.json`, kept outside git). A later commit that changes only `task.md` is re-run by the tester so the PASS always names HEAD.

Phases 1 to 8 have no tasks here yet. Before each phase starts, the main session proposes small tasks and the owner approves them (owner rule).

## Phase 0: Foundation

### P0-01 Monorepo toolchain

- Status: testing
- Description: pnpm + Turborepo workspace, strict TypeScript, ESLint, Prettier, Vitest, one smoke package (`packages/domain`).
- Acceptance: `pnpm check` (lint, format, typecheck, test, build) passes from a clean install. Node and package versions are pinned.
- Depends on: none
- Evidence: first clean-worktree check FAILED lint (`process is not defined` in tools/*.mjs, introduced by P0-04 and P0-12 scripts). Fixed in a follow-up commit (ESLint Node globals). After the fix `pnpm check` passes in a clean worktree: lint, format, typecheck, 3 tests, build. Local Node 24.24.0 and pnpm 12.31.0 under `.tools/` (gitignored). Checked by the main session only. The tester agent could not be used (see Open notes).
- Commit: 60bd102
- ADR: 0002

### P0-02 CLAUDE.md, task.md, plan, domain notes, ADR template

- Status: testing
- Description: short CLAUDE.md with commands, architecture rules and workflow. This file. `plan.md`. `docs/domain.md` without real names. ADR 0001.
- Acceptance: files exist; task fields match the brief; CLAUDE.md is short; no real organisation names in any tracked file.
- Depends on: none
- Evidence: name and secret scan of all files and history found none (see P0-13).
- Commit: a8ad8ab
- ADR: 0001

### P0-03 Version matrix

- Status: testing
- Description: record versions from registries and engine fields with the reasons for pins.
- Acceptance: ADR 0002 lists pins and the compatibility facts behind them.
- Depends on: none
- Evidence: registry reads 2026-12-29. Found TypeScript 7.1.2 exists but typescript-eslint 8.79.0 supports `<6.1.0`, so TypeScript 6.0.3 is pinned. vitest 5 and pg-boss 12 need Node 22.12 or newer.
- Commit: 55aa567 (ADR 0002 is part of the ADR commit)
- ADR: 0002

### P0-04 Docker Compose twin

- Status: testing
- Description: Postgres 17 with pgvector, an S3-compatible store (SeaweedFS, because MinIO no longer publishes images), Mailpit. A script connects to each.
- Acceptance: containers healthy; `node tools/check-local.mjs` passes; the app role cannot bypass RLS (P0-12 local run).
- Depends on: none
- Evidence: containers healthy; check-local printed PASS for postgres (PostgreSQL 17.12, pgvector present), s3 and mailpit.
- Commit: 1f5bec1
- ADR: 0007, 0021

### P0-05 CI workflow

- Status: testing
- Description: GitHub Actions with pinned action SHAs: checks, RLS proof against a Postgres service, full-history secret scan, dependency audit.
- Acceptance: workflow is valid and runs the same commands as `pnpm check`. Protection rules are set by the owner after the first push.
- Depends on: P0-01, P0-04
- Evidence: not yet run on GitHub (nothing is pushed). Locally: `pnpm audit` found no known vulnerabilities, gitleaks over the whole history found no leaks, YAML parse not run because no YAML tool is installed. First real run happens on the owner's first push.
- Commit: 2a88169
- ADR: 0017

### P0-06 Agents

- Status: testing
- Description: builder, tester, shipper in `.claude/agents/` with the fewest tools.
- Acceptance: three files with name, description, tool allowlist; behaviours match ADR 0013.
- Depends on: none
- Evidence: files written. The hook payload carries `agent_type` for subagents (Claude Code docs, read 2026-12-29), which the guard uses.
- Commit: 41f7559
- ADR: 0013

### P0-07 Guard hooks and pre-push check

- Status: testing
- Description: PreToolUse guard (`.claude/hooks/guard.py`), settings, `.githooks/pre-push`, and a block-test script.
- Acceptance: `bash .claude/hooks/test-blocks.sh` passes: pushes by non-shippers, force pushes, pushes to main, deletes, merges, deploys, hook bypass, editing guardrail files, tester editing product code, builder forging evidence, pre-push without matching PASS.
- Depends on: P0-06
- Evidence: 46 of 46 checks pass in the main session. The guard also blocked a real command in this session that contained a forbidden flag inside a heredoc, which showed the hook is live. A side effect was fixed (words inside quotes and heredocs no longer trigger rules).
- Commit: f35b3ae
- ADR: 0013

### P0-08 Threat model

- Status: testing
- Description: one-page STRIDE-lite threat model.
- Acceptance: each threat maps to a mitigation and a test or task.
- Depends on: none
- Evidence: `docs/threat-model.md`.
- Commit: 50107e4
- ADR: 0009, 0015, 0019

### P0-09 Skills search

- Status: testing (owner approved three skills on 2026-12-29; installed in P0-16)
- Description: find skills for Next.js, Express, Expo, PostgreSQL, testing, security, accessibility, UI design.
- Acceptance: each candidate has source, installs, purpose and reason; SKILL.md and scripts were read; official publishers preferred; nothing installed without approval and never with `-y`.
- Depends on: none
- Evidence: results and the read-through are in ADR 0016. Three recommended: Supabase Postgres best practices, Vercel web design guidelines, Anthropic frontend design.
- Commit: 23411ed
- ADR: 0016

### P0-10 Initial ADRs

- Status: testing
- Description: ADRs 0002 to 0020, proposed except 0007 (accepted by the owner) and 0001.
- Acceptance: each has status, context, options, decision, consequences.
- Depends on: P0-03
- Evidence: 20 files in `decisions/`. Drizzle and Better Auth findings are from their official docs read on 2026-12-29.
- Commit: 55aa567
- ADR: all

### P0-11 free-tier-limits.md

- Status: testing
- Description: every limit, what happens at the limit, upgrade path, demo-only statement.
- Acceptance: each limit has a source and read date.
- Depends on: none
- Evidence: `docs/free-tier-limits.md`.
- Commit: 78192e7
- ADR: 0007, 0020

### P0-12 Supabase RLS proof

- Status: blocked (needs the owner's free Supabase project; local part done)
- Description: prove on a free Supabase project that a custom role without BYPASSRLS can be created, logs in through the pooler, is blocked by RLS including reused connections, that the Data API roles have no grants, and that buckets are private. If it fails, stop and compare Neon.
- Acceptance: `node tools/rls-proof/run.mjs supabase` passes in session and transaction pooler modes.
- Depends on: P0-04
- Evidence: local run against Docker Postgres passed 13 of 13 checks (role flags, own-org visibility, zero rows with no setting or an empty string on a reused single connection, no leak outside the transaction, WITH CHECK, cannot disable RLS, cannot become postgres). Hosted run not done: no account yet.
- Commit: 9ee08f4
- ADR: 0007, 0009

### P0-13 Publication gate (public repository)

- Status: testing
- Description: before the first push, scan all files and the full history for secrets, personal data and real organisation names, and show the owner the scan result and the file list.
- Acceptance: private context file is outside the repo and gitignored and in no reachable commit; scan clean; owner has seen the result; no push without the owner's yes.
- Depends on: P0-02
- Evidence: gitleaks (git mode, 12 commits) found no leaks. Pattern search for real names, personal names, local paths and email addresses found none in files or history diffs, except the author identity in commit metadata: every commit carries the owner's personal email address. Decision needed (see report).
- Commit: n/a (no code)
- ADR: 0017

### P0-14 Guard hardening and MCP coverage

- Status: testing (three tester FAILs on 251d9c3, 436f150, ab65143; on 2026-12-30 the owner approved one final round and rewrote the acceptance criteria, ADR 0023; one retest on the final HEAD)
- Third FAIL (ab65143), 13 gaps, everything else green: MultiEdit tool name not handled (F1); symlinks not resolved (F2); `git log/show/diff --output=` writes files (F3); `docker run` with a writable bind mount (F4); macOS `security` keychain commands (F5); a glob in a directory name (F6); `wget -O` and awk redirects into protected paths (F7); the tester's test-path rule overlaps protected folders, for example `.claude/skills/tests/` (F8); `git am`, `git worktree add` into `.claude` (F9); `csh -c`, `xcrun`, `vim -c` (F10); `docker exec` and `docker inspect` print container environments (F11); `xargs -n1 git <<< push` (F12); `expo publish`, `git bundle` (F13). Each round fixed the findings of the round before and the new ones were less severe.
- Description: shell-aware guard (quotes, `bash -c`, `eval`, heredocs, here-strings, `git -C/-c`, prefixes, chaining, substitution, variables; unsure means block), MCP tool rules, `docs/guardrails.md` stating it is a guardrail and protected main plus CI is the control, CLAUDE.md no-guesswork rule.
- Acceptance (ADR 0023): the cases listed in `docs/guardrails.md` and `test-blocks.sh` are blocked and harmless text passes; the known limits are documented with impact and the real control that covers each; the guard is not a security boundary. Newly found gaps are documented and do not fail P0-14 unless they allow a push to `main`, expose secrets, or silently edit the guard or test evidence during normal work (then stop and tell the owner).
- Depends on: P0-06, P0-07
- Evidence: first tester run on 251d9c3 returned FAIL (undocumented bypasses, path-normalisation bug, Read/Grep/Glob and MCP not hooked, `.env` globs). Fixed in the main session (builders cannot edit hooks by design). Second tester run (436f150) also FAILED (case-insensitive paths, stdin and function forms, wrapper options, `.env` readers, identity changes, writes inside the repository's hidden git folder). Round 3 fixes: 697 cases pass; the pre-push hook now checks commit identities. Remaining long-tail bypass classes are documented in `docs/guardrails.md` for the owner to accept. Needs a third tester run.
- ADR: 0013, 0022

### P0-15 Commit identity and publication re-scan

- Status: testing
- Description: history rewritten to the owner's GitHub noreply address (author and committer), repo git config set, local username scrubbed from history, backup kept outside the repo, scan repeated.
- Acceptance: the old personal address and local username appear in no commit, file or ref; gitleaks clean; no real names; context file in no object.
- Depends on: P0-13
- Evidence: scans clean on 2026-12-29 (main session). Commit names still show the display name `MOHSIN-JAWADWALA`; the owner has not asked to change it.
- ADR: 0017

### P0-16 MCP assessment and approved skills

- Status: testing
- Description: assessment of five MCP servers from official sources (nothing installed), three approved skills installed from reviewed, pinned local copies with a hash manifest, ADR index table.
- Acceptance: ADR 0022 and 0016 record sources, permissions, cost and pins; `.claude/skills/MANIFEST.sha256` matches the files; agents cannot edit skills.
- Depends on: P0-09, P0-14
- Evidence: manifest written; guard tests cover skill and `.mcp.json` edits.
- ADR: 0016, 0022

### P0-19 ADRs follow the ADR 0001 format

- Status: testing
- Description: tester finding F11: add missing Context, Options, Decision and Consequences headings to proposed ADRs without changing any decision.
- Acceptance: every proposed ADR (0002-0006, 0008-0022) has the four headings; no decision changed.
- Depends on: P0-10
- Evidence: done by the builder agent (commit c9c0cc1); grep of headings clean.
- Commit: c9c0cc1
- ADR: 0001

### P0-17 Independent tester run

- Status: building (FAIL on 251d9c3, 436f150 and ab65143, all for P0-14 only; every other in-scope task PASSED on ab65143. Final retest on the exact HEAD, no commits after it before the push.)
- Description: the tester agent verifies the exact final commit in a clean worktree. Confirm the builder, tester and shipper load and each one's restrictions hold.
- Acceptance: tester PASS evidence for HEAD; each agent's restriction demonstrated.
- Depends on: P0-01 to P0-16 (except P0-09 and the hosted part of P0-12, which wait for the owner)
- Evidence: pending.

### P0-18 First push, CI and branch protection

- Status: todo (waits for the owner)
- Description: owner creates the public repo and pushes the initial `main` commit; the owner creates a fine-grained token limited to this repository (steps in `docs/first-push.md`); the shipper pushes the feature branch and opens a PR; CI runs; the owner sets protection (PR required, CI required, no force push, no deletion, applies to administrators, no required approvals).
- Acceptance: CI green on GitHub and a direct push to `main` is rejected.
- Depends on: P0-17
- Evidence: pending.
- ADR: 0017

## Open notes

- After the Supabase proof (P0-12) the owner removes `SUPABASE_ADMIN_DATABASE_URL` from `.env`. No production or admin credentials go into the environment the agents run in.
- Phase 7 starts by re-checking Expo Go on a real iPhone against Expo's own docs (they say a paid Apple Developer subscription is needed), which takes priority over the article the owner cited.
- No MCP server is installed. Each is proposed when its phase needs it (ADR 0022).

- History was rewritten once (before any push) so every author and committer is the owner's GitHub noreply address. Old SHAs no longer exist; task.md hashes were remapped. No tester evidence existed, so none was discarded. A backup of the old history is outside the repo.

- The tester, builder and shipper agent files are not loaded in this session ("Agent type 'tester' not found"), although the docs say new agent files load without a restart. So no task here has an independent tester PASS and none is marked `verified`. Statuses stay `testing`. The first real tester run happens after Claude Code is restarted in this folder, on the final Phase 0 commit.

- ADR 0021 records why SeaweedFS replaced MinIO in the local stack.
- Phase 1 onward: tasks not yet defined. They are proposed and approved by the owner before each phase.
