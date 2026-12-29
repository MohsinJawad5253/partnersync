# 0013 Agent workflow and enforcement

- Status: proposed
- Date: 2026-12-29

## Decision

Three agents in `.claude/agents/`, coordinated by the main session one task at a time.

- builder: implements one task with unit tests, commits locally on a feature branch, never pushes.
- tester: checks the exact commit in a clean worktree against the acceptance criteria, may add tests, never edits product code, returns PASS or FAIL with evidence tied to the commit SHA.
- shipper: pushes the feature branch and opens a PR only when the tester's PASS matches HEAD. Never edits code, force-pushes, pushes to `main`, merges or deploys.
- On FAIL the task returns to the builder. After three failures the task is blocked and the owner is asked.
- Enforcement is not prompts alone: PreToolUse hooks (blocked commands and per-agent path rules), a git `pre-push` hook that checks the tester evidence for HEAD, CI, and protected `main` configured by the owner. Local hooks can be bypassed (`--no-verify`, editing hooks), so CI and branch protection are the real backstop.
- Tester evidence is stored outside the commit tree (`.claude/evidence/<sha>.json`, gitignored) because adding it to a commit would change HEAD.
- A script attempts every forbidden action and expects a block. It runs in CI and in Phase 0.

## Consequences

- A tester PASS names an exact SHA. A later commit that changes only `task.md` (status bookkeeping) is re-run by the tester so evidence always matches HEAD. There is no ancestor shortcut.
- Agents cannot build themselves, so Phase 0 is done by the main session on a feature branch. Agents are first exercised in Phase 1 after a session reload.

## Limits of the guard (added after review)

The hook is a guardrail, not a security boundary. It parses shell commands, looks through `bash -c`, `eval`, heredocs and prefixes, and blocks when unsure. It cannot read script files. Protected main and required CI are the real control. Details and tests: `docs/guardrails.md`.
