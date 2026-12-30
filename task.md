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

- Status: blocked (local part done. The owner's first hosted run FAILED at the pg-boss step; the script is fixed; the owner reruns it. The hosted proof has NOT passed.)
- Description: prove on a free Supabase project that a custom role without BYPASSRLS can be created, logs in through the pooler, is blocked by RLS including reused connections, that the Data API roles have no grants, and that buckets are private. If it fails, stop and compare Neon.
- Acceptance: the owner runs `node tools/rls-proof/run.mjs supabase --secrets-file <file outside the repo> --cleanup` in a normal terminal (steps in `docs/supabase-proof.md`) and it passes in session and transaction pooler modes, the Postgres major version is 17 like local, and pg-boss (ADR 0008) works through at least one pooler mode. The output is redacted (no URL, password, host or project reference) and the owner pastes it. Hosted values never enter the repository, `.env` or an agent session. After a pass the owner deletes the admin URL line from the secrets file.
- Depends on: P0-04
- Evidence: FIRST HOSTED RUN FAILED (run by the owner in their own terminal against a free Supabase project). All 30 checks before the pg-boss step passed, then the pg-boss step stopped with `must be able to SET ROLE "partnersync_app"`. Cause: two bugs in `tools/rls-proof/run.mjs` that show only when the admin is not a superuser, as on Supabase. (1) `create schema pgboss_proof authorization <role>` needs the admin to be a member of that role; the script now runs `grant <role> to current_user with inherit true, set true` right after creating or altering the role (this syntax needs Postgres 16 or later; local and Supabase are 17). (2) On a rerun, `alter role ... nosuperuser ...` is refused for a non-superuser, so for an existing role the script now runs only `alter role %I with login password %L`; the "role is not powerful" check still verifies the attributes, and `create role` is unchanged. Reproduced and fixed locally with a non-superuser admin on local Postgres 17: the old script fails with the same message; the new script passes for a new role, for an existing role (second run), and with the superuser admin (15 of 15 local). **The hosted proof has not passed; the owner reruns it and sends the output.** Earlier: 2026-12-30: the proof now reads hosted values only from `--secrets-file` (refuses a path inside the repo or a group-readable file), prints everything through a redactor with a unit test, truncates the table between connection modes (a latent bug that would have failed the second hosted mode), checks the server major version, and checks pg-boss 12.43.0 (send, work, complete) through each connection mode. A simulated hosted run (the same local Postgres reached through the `--secrets-file` path, with the secrets file outside the repo) passed 27 of 27 with no secret in the output. Local run against Docker Postgres passed 15 of 15 checks (13 RLS checks plus the Postgres version and pg-boss checks) (role flags, own-org visibility, zero rows with no setting or an empty string on a reused single connection, no leak outside the transaction, WITH CHECK, cannot disable RLS, cannot become postgres). Hosted run not done: no account yet.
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

- Status: testing (FAILs on 251d9c3, 436f150, ab65143 and 6967fb6. On 2026-12-30 the owner accepted S1 to S9 and N1 to N11 as documented limits and ended guard work; ADR 0023 rewritten and accepted. No new search for bypasses.)
- Third FAIL (ab65143), 13 gaps, everything else green: MultiEdit tool name not handled (F1); symlinks not resolved (F2); `git log/show/diff --output=` writes files (F3); `docker run` with a writable bind mount (F4); macOS `security` keychain commands (F5); a glob in a directory name (F6); `wget -O` and awk redirects into protected paths (F7); the tester's test-path rule overlaps protected folders, for example `.claude/skills/tests/` (F8); `git am`, `git worktree add` into `.claude` (F9); `csh -c`, `xcrun`, `vim -c` (F10); `docker exec` and `docker inspect` print container environments (F11); `xargs -n1 git <<< push` (F12); `expo publish`, `git bundle` (F13). Each round fixed the findings of the round before and the new ones were less severe.
- Description: shell-aware guard (quotes, `bash -c`, `eval`, heredocs, here-strings, `git -C/-c`, prefixes, chaining, substitution, variables; unsure means block), MCP tool rules, `docs/guardrails.md` stating it is a guardrail and protected main plus CI is the control, CLAUDE.md no-guesswork rule.
- Acceptance (ADR 0023, rewritten 2026-12-30): the cases listed in `docs/guardrails.md` and `test-blocks.sh` are blocked and harmless text passes; the known limits (including S1 to S9 and N1 to N11) are documented with impact and the real control that covers each; the guard catches accidents and is not a security boundary. The real controls: no real secrets where agents run, `main` protected before any agent holds a GitHub token, CI as the deciding check, the owner's review and merge. The earlier stop rule is withdrawn.
- Depends on: P0-06, P0-07
- Evidence: first tester run on 251d9c3 returned FAIL (undocumented bypasses, path-normalisation bug, Read/Grep/Glob and MCP not hooked, `.env` globs). Fixed in the main session (builders cannot edit hooks by design). Second tester run (436f150) also FAILED (case-insensitive paths, stdin and function forms, wrapper options, `.env` readers, identity changes, writes inside the repository's hidden git folder). Round 3 fixes: 697 cases pass; the pre-push hook now checks commit identities. Remaining long-tail bypass classes are documented in `docs/guardrails.md` for the owner to accept. The third (ab65143) and fourth (6967fb6) runs also FAILED. On 2026-12-30 the owner accepted S1 to S9 and N1 to N11 as documented limits and ended guard work (ADR 0023); under the rewritten criteria the tester returned PASS (see P0-17).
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
- Acceptance: every ADR from 0002 to 0023, proposed or accepted, has the four headings; no decision changed.
- Depends on: P0-10
- Evidence: done by the builder agent (commit c9c0cc1); grep of headings clean.
- Commit: c9c0cc1
- ADR: 0001

### P0-17 Independent tester run

- Status: testing (FAIL on 251d9c3, 436f150, ab65143, 6967fb6 and 12e5765 (a fake token in a test file tripped the secret scan, since removed from history). PASS on c1c1dffa88d09518ed06760d4a2d12a6efab1530. The owner's first hosted proof then failed (P0-12), the proof script was fixed, so the tester runs once more on the new HEAD. Tester evidence is a local workflow aid; CI on GitHub decides.)
- Description: the tester agent verifies the exact final commit in a clean worktree. Confirm the builder, tester and shipper load and each one's restrictions hold.
- Acceptance: tester PASS evidence for HEAD; each agent's restriction demonstrated.
- Depends on: P0-01 to P0-16 (except P0-09 and the hosted part of P0-12, which wait for the owner)
- Evidence: pending.

### P0-18 First push, CI and branch protection

- Status: todo (waits for the owner: the hosted proof must pass first, then the owner pushes and opens the first PR)
- Description (order matters, `docs/first-push.md`): a) the owner creates the empty public repo and a fine-grained token for that repo only (Contents and Pull requests read and write, Metadata read, Workflows read and write, no Administration); b) with no agent running, the owner pushes `main` once from their own terminal with the token and the keychain helper switched off; c) the owner protects `main` immediately (PR required, no approvals, no force pushes, no deletions, no bypassing); d) the owner starts a separate Claude Code session with `GH_TOKEN` set only there, in which only the shipper runs; e) after CI's first run the owner adds the four required checks; f) the owner confirms a direct push to `main` is rejected, then reviews and merges the PR in the browser.
- Acceptance: CI green on GitHub and a direct push to `main` is rejected.
- Depends on: P0-17
- Evidence: pending.
- ADR: 0017

## Open notes

- Decisions of 2026-12-30: ADRs 0002, 0003, 0005, 0006, 0010, 0012, 0013, 0014, 0016, 0017, 0018, 0019, 0020 and 0022 accepted; 0015 (audit log keeps before and after values for non-personal fields), 0021 (images pinned by digest) and 0023 (rewritten) accepted with changes. Held as proposed: 0004 until the Phase 1 auth and RLS spike passes, 0008 until pg-boss works through a Supabase pooler mode (hosted proof), 0009 until the hosted proof passes, 0011 until the owner approves the worked examples.
- Hosted secrets live outside the repository (`docs/supabase-proof.md`). The repo's `.env` holds only throwaway local values. Agents never receive hosted database URLs; the owner types hosted values into the Render and Vercel dashboards.
- `docs/sandbox-proposal.md` holds the Claude Code sandbox and permission-rule proposal. It is not applied; the owner decides.

- After the Supabase proof (P0-12) the owner deletes the admin URL line from the secrets file outside the repo. No production or admin credentials go into the environment the agents run in.
- Phase 7 starts by re-checking Expo Go on a real iPhone against Expo's own docs (they say a paid Apple Developer subscription is needed), which takes priority over the article the owner cited.
- No MCP server is installed. Each is proposed when its phase needs it (ADR 0022).

- History was rewritten once (before any push) so every author and committer is the owner's GitHub noreply address. Old SHAs no longer exist; task.md hashes were remapped. No tester evidence existed, so none was discarded. A backup of the old history is outside the repo.

- The three agents loaded in later sessions and the tester ran four times on exact commits (see P0-17). The builder's and shipper's restrictions were checked through the guard's JSON interface and the tester's probes, not in live builder or shipper sessions: auto mode refused the first probing launch.

- ADR 0021 records why SeaweedFS replaced MinIO in the local stack.
- Phase 1 onward: tasks not yet defined. They are proposed and approved by the owner before each phase.
