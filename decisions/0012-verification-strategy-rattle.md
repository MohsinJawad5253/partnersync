# 0012 Verification strategy and Rattle

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Rattle (github.com/anthropics/rattle) is described on its repository page as a research preview that is not maintained, is not security audited, targets x86-64 Linux without glibc, and is built with Bazel. Only that page was read, not the guide.

## Options

- Run the Rattle spike in Phase 0: rejected (moved to Phase 4 in plan v2).
- Rattle spike at the start of Phase 4, limited to 2 days: chosen.
- If it fails: Lean 4 or Dafny models, or property-based tests (fast-check) alone.

## Decision

- The Rattle spike is deferred to the start of Phase 4 and limited to 2 days. Phase 0 only records this decision.
- Scope if it works: a small pure model of allocation conservation, carry-forward total, non-negative installments with explicit overpayment, valid status transitions, and deadline classes with no gaps or overlaps. Run in a pinned Linux x86-64 container, never in production.
- Production is the TypeScript in `packages/domain`. Both run on the same large set of generated and edge-case inputs and results must be identical.
- Wording rule: this proves the Rattle model meets its stated contracts. The TypeScript is tested against that model, not proved. The specification and its translation are assumed. Nothing here claims the whole system or the hardware is verified.
- If the spike fails: record an ADR and use a mature alternative (Lean 4 or Dafny models, or property-based tests alone).
- `docs/assurance.md` (Phase 4) holds the table of component, method, proved, tested only, assumed.

## Consequences

- Phase 4 does not depend on the spike succeeding.
