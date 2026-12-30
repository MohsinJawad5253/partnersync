// Run markers and the refusal rule of the identity proof (P1-13). Pure: no I/O.
//
// Everything the proof creates carries its run id: organisations are named `identity-proof-<run>-<mode>-<a|b>` and
// people are `<run>-<mode>-<a|b|invitee>@example.test`. A run id is 8 hex characters and is recorded in the ledger table
// `identity_proof.runs` BEFORE the run creates anything. So "created by this proof" means: the name carries the shape AND
// the run id is in the ledger. Anything else found in the identity tables is data the proof does not recognise, and the
// proof refuses to run (and to clean up) rather than touch it.

import { Buffer } from "node:buffer";

export const MODES = Object.freeze(["session", "transaction"]);

const RUN = "[0-9a-f]{8}";
export const ORG_NAME_RE = new RegExp(`^identity-proof-(${RUN})-(session|transaction)-(a|b)$`);
export const EMAIL_RE = new RegExp(`^(${RUN})-(session|transaction)-(a|b|invitee)@example\\.test$`);

export const newRunId = (randomBytes) => Buffer.from(randomBytes(4)).toString("hex");
export const isRunId = (value) => new RegExp(`^${RUN}$`).test(String(value));

export const orgName = (runId, mode, which) => `identity-proof-${runId}-${mode}-${which}`;
export const userEmail = (runId, mode, who) => `${runId}-${mode}-${who}@example.test`;

/** The run id inside a marked organisation name, or null. */
export const runOfOrgName = (name) => ORG_NAME_RE.exec(String(name))?.[1] ?? null;
/** The run id inside a marked email address, or null. */
export const runOfEmail = (email) => EMAIL_RE.exec(String(email))?.[1] ?? null;

/** Regular expressions (as text, for Postgres `~`) that match exactly the names of one run. */
export const orgNamePatternFor = (runId) => `^identity-proof-${runId}-(session|transaction)-(a|b)$`;
export const emailPatternFor = (runId) =>
  `^${runId}-(session|transaction)-(a|b|invitee)@example\\.test$`;

/**
 * Every table the proof knows. A table in a `ps_*` schema (or in `identity_proof`) that is not listed here is data the
 * proof cannot account for: a later migration added it, so it may hold real rows.
 */
export const KNOWN_TABLES = Object.freeze([
  "identity_proof.runs",
  "ps_app.audit_log",
  "ps_app.invitations",
  "ps_app.memberships",
  "ps_app.organizations",
  "ps_app.reset_links",
  "ps_auth.account",
  "ps_auth.session",
  "ps_auth.user",
  "ps_auth.verification",
  "ps_meta.migrations",
]);

export const unknownTables = (tables) => tables.filter((t) => !KNOWN_TABLES.includes(t));

/**
 * Decides whether the project holds only data this proof created.
 * facts: { tables: string[], orgNames: string[], userEmails: string[], verificationRows: number }
 * knownRuns: a Set of run ids from the ledger (empty when the ledger does not exist).
 * Returns { ok, reasons } where each reason is a COUNT or a table name: never a name, an email or any row content.
 */
export function assessData(facts, knownRuns) {
  const reasons = [];
  const strangerOrgs = facts.orgNames.filter((n) => {
    const run = runOfOrgName(n);
    return run === null || !knownRuns.has(run);
  }).length;
  if (strangerOrgs > 0) reasons.push(`${strangerOrgs} organisation(s) not created by this proof`);
  const strangerUsers = facts.userEmails.filter((e) => {
    const run = runOfEmail(e);
    return run === null || !knownRuns.has(run);
  }).length;
  if (strangerUsers > 0) reasons.push(`${strangerUsers} user(s) not created by this proof`);
  if (facts.verificationRows > 0) {
    reasons.push(
      `${facts.verificationRows} row(s) in ps_auth.verification (this proof never leaves any)`,
    );
  }
  const strange = unknownTables(facts.tables);
  if (strange.length > 0) {
    reasons.push(`table(s) this proof does not know: ${strange.join(", ")}`);
  }
  return { ok: reasons.length === 0, reasons };
}

export const REFUSAL_HELP =
  "Nothing was changed. This proof only runs on a project that holds made-up data of its own. Use a separate project " +
  "(docs/identity-proof.md, section 'Refusal').";
