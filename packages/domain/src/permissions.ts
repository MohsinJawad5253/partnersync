// Roles and the permission matrix (P1-04). Pure: no I/O, no clock, no randomness.
//
// Source: docs/domain.md (Roles), plan.md section 4 and assumption A5. The owner approved the matrix on 2026-12-30,
// including these four choices that go beyond those texts:
//   - member.list is admin only (the member list shows people's details).
//   - mou.activate is admin and program_manager.
//   - finance.view is not for viewer (money figures are for admin, program_manager and finance).
//   - writeoff.create is admin only.
// report.export is not for viewer either.
//
// Status of the rows (docs/permission-matrix.md):
//   - FINAL for Phase 1: the identity actions (org.*, member.*, invitation.*, reset_link.create, audit_log.read).
//   - PROVISIONAL: the mou, funder, project, finance, obligation, alert, dashboard, report, search and privacy
//     actions. They are shown to the owner again in the phase that builds them.
//
// Rules that go with the matrix (the API must enforce them in the phase that builds each feature):
//   (a) A viewer may see the terms written in an MOU, including agreed amounts, but not invoices, payments,
//       balances or write-offs. Dashboards, reports, alerts and search must filter by finance.view on the server.
//       A page permission such as dashboard.view alone never grants finance data.
//   (b) mou.activate requires both the financial and the non-financial approvals to be complete. The server checks
//       this (Phase 3), not this table.
//   (c) One admin may do both approvals. This is an accepted limit for small teams; the audit log records who did
//       each.
//
// From pull request B on, the API must enforce this matrix on every route. Row-level security (ADR 0009) is a separate, second check.

export const ROLES = Object.freeze(["admin", "program_manager", "finance", "viewer"] as const);
export type Role = (typeof ROLES)[number];

const ROLE_SET: ReadonlySet<string> = new Set(ROLES);

export function isRole(x: unknown): x is Role {
  return typeof x === "string" && ROLE_SET.has(x);
}

export const ACTIONS = Object.freeze([
  "org.view",
  "org.update",
  "member.list",
  "member.invite",
  "member.change_role",
  "member.remove",
  "invitation.list",
  "invitation.revoke",
  "reset_link.create",
  "audit_log.read",
  "mou.view",
  "mou.upload",
  "mou.review_nonfinancial",
  "mou.review_financial",
  "mou.approve_nonfinancial",
  "mou.approve_financial",
  "mou.activate",
  "mou.decide_extend_close",
  "funder.view",
  "funder.manage",
  "project.view",
  "project.manage",
  "finance.view",
  "invoice.manage",
  "payment.record",
  "payment.reverse",
  "writeoff.create",
  "obligation.view",
  "obligation.manage",
  "alert.view",
  "recommendation.acknowledge",
  "dashboard.view",
  "report.view",
  "report.export",
  "search.ask",
  "privacy.export",
  "privacy.erase",
] as const);
export type Action = (typeof ACTIONS)[number];

const ACTION_SET: ReadonlySet<string> = new Set(ACTIONS);

export function isAction(x: unknown): x is Action {
  return typeof x === "string" && ACTION_SET.has(x);
}

const ALL: readonly Role[] = Object.freeze([
  "admin",
  "program_manager",
  "finance",
  "viewer",
] as const);
const ADMIN: readonly Role[] = Object.freeze(["admin"] as const);
const ADMIN_PM: readonly Role[] = Object.freeze(["admin", "program_manager"] as const);
const ADMIN_FIN: readonly Role[] = Object.freeze(["admin", "finance"] as const);
const ADMIN_PM_FIN: readonly Role[] = Object.freeze([
  "admin",
  "program_manager",
  "finance",
] as const);

/** The compiler forces every action to be listed here. */
export const PERMISSIONS: Readonly<Record<Action, readonly Role[]>> = Object.freeze({
  "org.view": ALL,
  "org.update": ADMIN,
  "member.list": ADMIN,
  "member.invite": ADMIN,
  "member.change_role": ADMIN,
  "member.remove": ADMIN,
  "invitation.list": ADMIN,
  "invitation.revoke": ADMIN,
  "reset_link.create": ADMIN,
  "audit_log.read": ADMIN,
  "mou.view": ALL,
  "mou.upload": ADMIN_PM,
  "mou.review_nonfinancial": ADMIN_PM,
  "mou.review_financial": ADMIN_FIN,
  "mou.approve_nonfinancial": ADMIN_PM,
  "mou.approve_financial": ADMIN_FIN,
  "mou.activate": ADMIN_PM,
  "mou.decide_extend_close": ADMIN,
  "funder.view": ALL,
  "funder.manage": ADMIN_PM,
  "project.view": ALL,
  "project.manage": ADMIN_PM,
  "finance.view": ADMIN_PM_FIN,
  "invoice.manage": ADMIN_FIN,
  "payment.record": ADMIN_FIN,
  "payment.reverse": ADMIN_FIN,
  "writeoff.create": ADMIN,
  "obligation.view": ALL,
  "obligation.manage": ADMIN_PM,
  "alert.view": ALL,
  "recommendation.acknowledge": ADMIN_PM,
  "dashboard.view": ALL,
  "report.view": ALL,
  "report.export": ADMIN_PM_FIN,
  "search.ask": ALL,
  "privacy.export": ADMIN,
  "privacy.erase": ADMIN,
});

/**
 * True only when role and action are both known and the matrix allows the pair. Anything else is denied, including
 * non-strings and names such as "__proto__" or "constructor" (the checks use sets, never property lookup on input).
 */
export function can(role: unknown, action: unknown): boolean {
  if (!isRole(role) || !isAction(action)) return false;
  return PERMISSIONS[action].includes(role);
}

export function rolesAllowedFor(action: Action): readonly Role[] {
  return PERMISSIONS[action];
}

export function actionsAllowedFor(role: Role): readonly Action[] {
  return Object.freeze(ACTIONS.filter((a) => PERMISSIONS[a].includes(role)));
}
