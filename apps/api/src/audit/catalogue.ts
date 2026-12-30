// What each audit action may carry in `before` and `after` (ADR 0015: non-personal fields only).
//
// The action names and their entity types are in @partnersync/contracts (clients filter by them). This file adds, for
// every action, the keys the two snapshots may hold and the kind of value each key takes. A key that is not listed is
// refused by `writeAudit`, so a new field cannot reach the audit log by accident: someone has to add it here, in a
// reviewed change, with a kind that is not free text.
//
// Keys written by the SQL functions of migration 0004 (organization.created, member.added, invitation.accepted) are
// listed with exactly the keys those functions write, so the same allowlist describes every row in the table.
import { type AuditAction } from "@partnersync/contracts";
import { ROLES } from "@partnersync/domain";

/**
 * The kind of value a key takes. There is deliberately no "free text" kind: a name, an email or a note cannot be
 * stored, and a token cannot hide in a text field.
 *  - uuid       an identifier made by the database (organisation, membership, invitation, reset link ids)
 *  - userId     a Better Auth user id (opaque text, 1 to 200 of A-Z a-z 0-9 _ -; never an email)
 *  - enum       one of a fixed list (a role, a reason)
 *  - timestamp  UTC ISO 8601 with a Z
 *  - count      a non-negative integer
 *  - flag       a boolean
 * Any key may also be null.
 */
export type KeyKind =
  | { readonly kind: "uuid" }
  | { readonly kind: "userId" }
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "timestamp" }
  | { readonly kind: "count" }
  | { readonly kind: "flag" };

const uuid: KeyKind = { kind: "uuid" };
const userId: KeyKind = { kind: "userId" };
const timestamp: KeyKind = { kind: "timestamp" };
const count: KeyKind = { kind: "count" };
const role: KeyKind = { kind: "enum", values: ROLES };

/** Why a reset link was cancelled (P1-09). Short fixed words, never free text. */
export const RESET_LINK_CANCEL_REASONS = [
  "by_admin",
  "joined_another_org",
  "member_removed",
  "replaced",
] as const;
const cancelReason: KeyKind = { kind: "enum", values: RESET_LINK_CANCEL_REASONS };

export interface AuditShape {
  readonly before: Readonly<Record<string, KeyKind>>;
  readonly after: Readonly<Record<string, KeyKind>>;
}

/** Every action of the catalogue has an entry (a type error otherwise, and a test). */
export const AUDIT_ALLOWLIST: Readonly<Record<AuditAction, AuditShape>> = {
  // ps_identity.create_organization
  "organization.created": {
    before: {},
    after: { organization_id: uuid, created_by_user_id: userId },
  },
  // ps_identity.accept_invitation and create_organization
  "member.added": {
    before: {},
    after: { membership_id: uuid, user_id: userId, role, invitation_id: uuid },
  },
  // ps_identity.accept_invitation
  "invitation.accepted": {
    before: {},
    after: { invitation_id: uuid, membership_id: uuid, accepted_by_user_id: userId, role },
  },
  "member.role_changed": {
    before: { membership_id: uuid, user_id: userId, role },
    // invitations_revoked: set when an Admin is demoted (their open invitations are revoked with the change).
    after: { membership_id: uuid, user_id: userId, role, invitations_revoked: count },
  },
  "member.removed": {
    before: { membership_id: uuid, user_id: userId, role },
    // invitations_revoked: how many open invitations the removed person had created (they are revoked with them).
    after: { invitations_revoked: count, reset_links_cancelled: count },
  },
  "invitation.created": {
    before: {},
    after: { invitation_id: uuid, role, expires_at: timestamp },
  },
  "invitation.revoked": {
    before: { invitation_id: uuid, role, expires_at: timestamp },
    after: { invitation_id: uuid, revoked_at: timestamp },
  },
  "invitation.revoked_creator_lost_admin": {
    before: { invitation_id: uuid, role, expires_at: timestamp, created_by_user_id: userId },
    after: { invitation_id: uuid, revoked_at: timestamp },
  },
  "reset_link.created": {
    before: {},
    after: { reset_link_id: uuid, membership_id: uuid, expires_at: timestamp },
  },
  "reset_link.used": {
    before: {},
    after: { reset_link_id: uuid, membership_id: uuid, used_at: timestamp },
  },
  "reset_link.cancelled": {
    before: {},
    after: {
      reset_link_id: uuid,
      membership_id: uuid,
      cancelled_at: timestamp,
      reason: cancelReason,
    },
  },
};
