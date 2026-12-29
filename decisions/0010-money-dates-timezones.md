# 0010 Money, dates and time zones

- Status: proposed
- Date: 2026-12-29

## Decision

- Money is whole paise in `bigint` columns, never floats. Currency column kept, only INR in v1. In TypeScript, a branded `bigint` (Paise) is the proposed representation. The smoke module in `packages/domain` may change in Phase 4.
- Timestamps are `timestamptz`, stored as UTC.
- Contract dates (effective, expiry, due) are SQL `date`, never timestamps. They are evaluated in the organisation's IANA time zone (default Asia/Kolkata). "Today" is computed by passing an explicit clock into domain functions, never by reading the system time inside them.

## Consequences

- JSON APIs send paise as strings to avoid JavaScript number limits, dates as `YYYY-MM-DD`.
- Property tests cover time zone boundaries (midnight, month ends).
