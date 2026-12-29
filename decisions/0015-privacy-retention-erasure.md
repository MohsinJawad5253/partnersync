# 0015 Privacy, retention, export and erasure

- Status: proposed
- Date: 2026-12-29

## Context

Personal data: user names and emails, session data, contact persons named inside MOUs, audit log actors. Demo data is synthetic. These rules apply before any real data.

## Options

- Delete a user's rows on request: breaks the append-only audit log. Rejected in favour of pseudonymisation (tombstone name and email, id kept).
- Store personal values in the audit log: rejected in favour of actor ids and field names only.
- Rely on backups expiring: erased data survives until then, so a minimal erasure log is kept and replayed after a restore.
- Fixed retention periods: rejected in favour of configurable per-organisation retention with proposed defaults.

## Decision

- Retention is configurable per organisation. Proposed defaults: audit log 7 years, ledger 8 years, MOU documents for the contract life plus 8 years, sessions 30 days, job payloads 30 days, LLM logs hold no document text.
- Export: a person's data can be exported as JSON by an Admin.
- Deletion: a user is pseudonymised (tombstone name and email, id kept). The audit log stores actor ids and field names, never personal values, so it stays append-only and valid. Personal data in MOUs is removed from derived data (fields, chunks, embeddings) on request. A source document is kept when law or contract requires it, and the exception is logged.
- Backups: erased data can survive in backups until they expire. A minimal erasure log is kept and replayed after any restore. The restore drill tests this.
- Invitation and reset links are never logged (ADR 0004).

## Consequences

- Audit snapshots must avoid personal values, enforced by a test.
