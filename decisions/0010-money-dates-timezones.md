# 0010 Money, dates and time zones

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Payments, installments and contract deadlines depend on exact amounts and on what "today" means in the organisation's time zone (plan.md assumptions A2 and A3: rupees only, default zone Asia/Kolkata).

## Options

- Money as floating point numbers: rounding errors. Rejected.
- Money as whole paise in `bigint`: chosen.
- Contract dates as timestamps: they shift across time zones. Rejected in favour of SQL `date`.
- Domain functions that read the system clock: not testable at time zone boundaries. Rejected in favour of an explicit clock argument.

## Decision

- Money is whole paise in `bigint` columns, never floats. Currency column kept, only INR in v1. In TypeScript, a branded `bigint` (Paise) is the proposed representation. The smoke module in `packages/domain` may change in Phase 4.
- Timestamps are `timestamptz`, stored as UTC.
- Contract dates (effective, expiry, due) are SQL `date`, never timestamps. They are evaluated in the organisation's IANA time zone (default Asia/Kolkata). "Today" is computed by passing an explicit clock into domain functions, never by reading the system time inside them.

## Consequences

- JSON APIs send paise as strings to avoid JavaScript number limits, dates as `YYYY-MM-DD`.
- Property tests cover time zone boundaries (midnight, month ends).
