# 0011 Ledger, shortfall, MOU versions and activation

- Status: proposed, held by the owner on 2026-12-30 until the owner approves the worked examples (before Phase 4)
- Date: 2026-12-29

## Context

Payments must never be counted twice or silently rewritten, amendments must not change what was already paid, and shortfall rules need the owner's approval before Phase 4 (see Status).

## Options

- Edit ledger entries in place to correct them: loses history. Rejected in favour of reversing entries with a reason.
- Store shortfall by changing the original installment amounts: risks counting the total owed twice. Rejected in favour of derived views.
- Rewrite installments that already have payments when an MOU is amended: rejected in favour of frozen installments and adjustment installments.
- Create the project, installments and obligations in several separate steps: rejected in favour of one transactional, idempotent activation. No other alternative was weighed in detail; revisit if the Consequences prove costly.

## Decision

- Payments are an append-only ledger. Corrections are reversing entries with a reason.
- Original installment amounts never change. Shortfall and carry-forward are derived views, so total owed is never counted twice.
- A shortfall begins at the earlier of the due date passing (plus configurable grace, default 0) or Finance marking the installment closed with shortfall.
- TDS counts toward settling the installment. GST is a separate invoice amount, never a shortfall. Overpayment is unapplied credit that Finance applies explicitly.
- MOUs are versioned. An amendment is a new version. Installments with any ledger entry are frozen and changes create adjustment installments.
- Activation is one transactional, idempotent step from approved terms to project, installments and obligations. Every created record links to its source term and MOU version.
- Worked examples (partial payment, overpayment, TDS, GST, reversal, last installment) are in `plan.md` section 3c and move to `docs/domain.md` once approved.

## Consequences

- Domain rules live in `packages/domain` as pure functions with property tests.
