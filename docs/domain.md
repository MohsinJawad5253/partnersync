# Domain knowledge

Generic knowledge for building PartnerSync. It contains no real organisation names and no MOU contents.

## The problem

Skilling and social programmes are funded by corporate and institutional partners under a Memorandum of Understanding (MOU) per partner. Each MOU differs in structure and in how many terms it has: roughly 6 for a small event sponsorship to 20 or more for a multi-location skilling contract. Many arrive as scanned image PDFs. Teams track them by hand in spreadsheets, so deadlines, payments and obligations get missed.

## Core ideas

- A funder (partner) has many projects. A project has one or more MOU versions. An amendment is a new version, never an overwrite.
- A MOU defines installments (also called tranches): amount or share of the grant, a release condition, and a due date or month.
- A MOU defines obligations with dates: expiry, recurring reports, and compliance deliverables.
- Terms vary per MOU: targets (trainees, placements, quotas), budgets and overheads, locations, compliance and code-of-conduct clauses, post-placement support. They are stored as typed core fields plus JSONB for the varying ones. They are not an entity-attribute-value table.
- Every extracted value must carry its source page, clause, quoted text, confidence and review status. AI proposes, a person approves. Unapproved values never drive payments, alerts or reports.

## Money

- Installments are invoiced to the funder and paid in whole or part, sometimes late, sometimes with tax deducted at source (TDS). GST is a separate amount on the invoice.
- A partial payment leaves a shortfall. The shortfall is carried forward into the next request, but the original installment amounts never change and total owed is never counted twice.
- Overpayments are held as unapplied credit.
- See ADR 0011 for the proposed rules and worked examples.

## Open question: "GLR"

The word GLR appears in the source material for a recurring schedule of something raised to the funder at a cadence (monthly, quarterly, half-yearly or yearly). Its meaning is unconfirmed. The prototype guessed "general ledger report". Until confirmed, PartnerSync models it as a generic obligation schedule with a configurable label, cadence and due offset. Raising one does not create an invoice.

## Roles

- Admin: everything, including members and decisions to extend or close.
- Program Manager: uploads and reviews MOUs, manages obligations.
- Finance: invoices, payments, reversals with a reason, approves financial fields.
- Viewer: read-only.

## Risk and recommendations

The system can recommend extending or closing a partnership using payment history and deadlines. A person decides. It is never automatic.

## Lessons from an earlier prototype (do not repeat)

- Truncating documents to fit a model limit silently dropped clauses in long contracts.
- Running OCR and AI inside web requests blocked users and exhausted memory.
- A hard page cap, one-owner data model without organisations or roles, silent fallbacks to fake data and failing tests all caused problems.
- Duplicate invoice uploads were not detected.
- Image-only invoices were not handled by the same path as PDFs.

## Documents

MOUs can be digital PDFs, scans, short or long, and table-heavy. Document text is untrusted data and may contain instructions aimed at the AI. Only synthetic or redacted documents are used until the gates in ADR 0007 are met.
