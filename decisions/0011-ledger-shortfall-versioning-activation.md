# 0011 Ledger, shortfall, MOU versions and activation

- Status: proposed (shortfall rules and worked examples need the owner's approval before Phase 4)
- Date: 2026-12-29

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
