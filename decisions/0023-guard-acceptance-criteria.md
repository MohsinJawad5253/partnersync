# 0023 What the agent guard promises, and what actually protects the repository

- Status: accepted (by the owner on 2026-12-30), rewritten before acceptance
- Date: 2026-12-30

## Context

ADR 0013 added hooks that restrict the builder, tester and shipper. The independent tester attacked the guard in four runs (commits 251d9c3, 436f150, ab65143, 6967fb6). Every run found new bypasses. The last run found nine that reach a stop rule (S1 to S9) and eleven lesser ones (N1 to N11). They include pushing to `main` through a git sub-program called by path, reading `.env` through `git grep --no-index`, `rg -g` or a read-only docker mount, and editing the guard through `git apply`, `patch` or `tar -x` (which also lets an agent forge tester evidence).

The cause is structural. A guard that matches commands cannot stop an agent that can run programs from reading a file or running another program. More rounds would keep finding gaps. Everything else in Phase 0 passed on every run.

## Options

1. Keep fixing the guard until the tester finds nothing. The tail has no end.
2. Replace the pattern guard with an allow-list. Sturdier, but it blocks much legitimate work and is still not a boundary.
3. Accept the guard as a guard against accidents and remove what it was protecting: no real secrets where agents run, `main` protected before any agent holds a GitHub token, and CI as the deciding check.

## Decision

Option 3, decided by the owner on 2026-12-30. S1 to S9 and N1 to N11 are accepted as documented limits. There are no further guard rounds.

**The guard catches accidents. It is not a security boundary** and nothing in this repository relies on it as one. Claude Code's own sandbox documentation says the same about Bash sandboxing: it is not a security boundary. The real protection is:

1. **No real secrets where agents run.** The repository's `.env` holds only throwaway local Docker values. Hosted secrets live in a file outside the repository that the owner reads only in their own terminal. Hosted database URLs are never given to an agent, in any phase; the owner enters them in the Render and Vercel dashboards. An agent can read `.env`, the environment and any file its user can read (through interpreters and other routes the guard does not see), so the only safe state is that there is nothing real to read.
2. **`main` is protected before any agent holds a GitHub token.** A pull request is required, force pushes and deletion are blocked, and the rule applies to administrators. The owner pushes `main` once from their own terminal, protects it, and only then starts a separate session that holds a token, in which only the shipper runs.
3. **CI on GitHub is the deciding check.** The local tester evidence file can be forged, so it is a workflow aid, not proof. A pull request that touches `.claude/`, `.githooks/`, `.github/` or `CLAUDE.md` is flagged at the top of its description so the owner reads those changes.
4. **The owner reviews and merges.** The fine-grained token can technically merge a pull request, because merging needs the same Contents write permission as pushing. Only the owner's habit and the guard (which is not a boundary) prevent that.
5. **Claude Code's sandbox and permission rules** are an extra layer, proposed in `docs/sandbox-proposal.md` and applied only if the owner approves. Also not a boundary.

P0-14 is done when: the cases listed in `docs/guardrails.md` and `.claude/hooks/test-blocks.sh` are blocked and harmless text passes; the known limits are documented with their impact and the control that covers each; and the guard is described as above. The earlier stop rule (stop if a bypass reaches `main`, secrets or the guard) is withdrawn: such a bypass is now a documented limit, covered by the controls above.

## Consequences

- Phase 0 can finish without the guard being complete, which it cannot be.
- The Supabase proof reads hosted values from a file the owner names (`--secrets-file`), refuses a file inside the repository or readable by other users, and redacts everything it prints, so the owner can paste its output.
- The owner reads pull request diffs that touch the flagged folders and files.
- If the guard or sandbox ever blocks too much work, or accidents keep slipping through, an allow-list for the builder and tester is the next step and needs a new ADR that supersedes this one.
