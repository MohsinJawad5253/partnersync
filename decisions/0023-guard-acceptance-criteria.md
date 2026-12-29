# 0023 What the agent guard promises, and when P0-14 is done

- Status: proposed (decided by the owner on 2026-12-30; becomes accepted when the owner accepts the ADR table)
- Date: 2026-12-30

## Context

ADR 0013 added hooks that restrict the builder, tester and shipper. The independent tester attacked the guard in three runs (commits 251d9c3, 436f150, ab65143) and each run found new bypasses, 13 on the last run, all of lower severity than the first run. A pattern-based guard over shell commands has a long tail: scripts, wrappers and interpreters cannot be fully read. Everything else in Phase 0 passed on every run.

CLAUDE.md says a task is blocked after three tester FAILs and the owner decides. The owner decided on 2026-12-30.

## Options

1. Another open-ended round, then retest, repeating until the tester finds nothing. The tail is unbounded, so this may never finish.
2. One final round that fixes the concrete findings, documents the rest with its impact and the control that covers it, and retests once. Newly found gaps do not fail P0-14 unless they allow a push to `main`, expose secrets, or silently change the guard or the test evidence during normal work.
3. Replace the pattern guard with an allow-list for the builder and tester. Robust, but blocks much legitimate work and was not chosen now.

## Decision

Option 2. The acceptance criteria for P0-14 are rewritten as:

- The cases listed in `docs/guardrails.md` and `.claude/hooks/test-blocks.sh` are blocked (bypass forms, MCP writes, protected paths, symlinks, `.env`, docker mounts, identity changes), and harmless text still passes.
- The known limits are documented in `docs/guardrails.md`, each with its impact and the real control that covers it.
- The guard is **not a security boundary**. The real controls are: the shipper-only push with a matching tester PASS (local hook), a GitHub token limited to this one repository, protected `main` (pull request required, CI required, no force push, no deletion, applied to administrators), and the owner's review and merge.
- The stop rule: if the final tester run finds a way to push to `main`, expose secrets, or silently edit the guard or test evidence during normal work, work stops and the owner is told. Any other new gap is documented, not fixed, and does not fail P0-14.

## Consequences

- Phase 0 can finish without proving the guard complete, which it cannot be.
- The owner must read pull request diffs that touch `.claude/`, `.githooks/`, `.github/` or `.mcp.json`.
- If the guard ever blocks too much work, or the accepted gaps start to matter, option 3 is the next step and needs a new ADR that supersedes this one.
