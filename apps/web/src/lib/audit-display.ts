// How an audit entry is shown (P1-12 part 2). The API returns `before` and `after` as small records of non-personal
// fields (ADR 0015), but this page does not trust that: it never prints the records. Each entry shows only the keys on
// the list below, each with a fixed label and a value checked against the shape of its kind (an id, a role from the list,
// a time, a count, a reason from the list). Anything else, an unknown key, a long string, an email-looking value, is left
// out, so unexpected content can never reach the screen. The list mirrors the API's allowlist
// (apps/api/src/audit/catalogue.ts); a key the API adds later simply does not show until it is added here.
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  ROLE_NAMES,
  type AuditEntry,
} from "@partnersync/contracts";
import { formatDateTime, roleLabel } from "./labels";

const ACTION_LABELS: Readonly<Record<string, string>> = {
  "organization.created": "Organisation created",
  "member.added": "Member added",
  "invitation.accepted": "Invitation accepted",
  "member.role_changed": "Role changed",
  "member.removed": "Member removed",
  "invitation.created": "Invitation created",
  "invitation.revoked": "Invitation revoked",
  "invitation.revoked_creator_lost_admin": "Invitation revoked (its creator is no longer an Admin)",
  "reset_link.created": "Reset link created",
  "reset_link.claimed": "Reset link spent",
  "reset_link.used": "Password reset completed",
  "reset_link.failed": "Password reset failed",
  "reset_link.cancelled": "Reset link cancelled",
};

const ENTITY_LABELS: Readonly<Record<string, string>> = {
  organization: "Organisation",
  membership: "Membership",
  invitation: "Invitation",
  reset_link: "Reset link",
};

export function actionLabel(action: string): string {
  return Object.hasOwn(ACTION_LABELS, action) ? (ACTION_LABELS[action] as string) : "Other event";
}

export function entityTypeLabel(entityType: string): string {
  return Object.hasOwn(ENTITY_LABELS, entityType) ? (ENTITY_LABELS[entityType] as string) : "Other";
}

/** The options of the two filters, from the catalogue of @partnersync/contracts. */
export const ACTION_FILTER_OPTIONS: readonly { value: string; label: string }[] = AUDIT_ACTIONS.map(
  (value) => ({ value, label: actionLabel(value) }),
);
export const ENTITY_FILTER_OPTIONS: readonly { value: string; label: string }[] =
  AUDIT_ENTITY_TYPES.map((value) => ({ value, label: entityTypeLabel(value) }));

type Kind = "uuid" | "userId" | "role" | "timestamp" | "count" | "reason";

const KEYS: Readonly<Record<string, { label: string; kind: Kind }>> = {
  organization_id: { label: "Organisation id", kind: "uuid" },
  created_by_user_id: { label: "Created by", kind: "userId" },
  membership_id: { label: "Membership id", kind: "uuid" },
  user_id: { label: "Person", kind: "userId" },
  role: { label: "Role", kind: "role" },
  invitation_id: { label: "Invitation id", kind: "uuid" },
  accepted_by_user_id: { label: "Accepted by", kind: "userId" },
  invitations_revoked: { label: "Invitations revoked", kind: "count" },
  reset_links_cancelled: { label: "Reset links cancelled", kind: "count" },
  reset_links_cancelled_as_creator: {
    label: "Reset links cancelled (made by this person)",
    kind: "count",
  },
  expires_at: { label: "Expires", kind: "timestamp" },
  revoked_at: { label: "Revoked", kind: "timestamp" },
  reset_link_id: { label: "Reset link id", kind: "uuid" },
  used_at: { label: "Used", kind: "timestamp" },
  cancelled_at: { label: "Cancelled", kind: "timestamp" },
  reason: { label: "Reason", kind: "reason" },
};

const REASONS: Readonly<Record<string, string>> = {
  by_admin: "By an Admin",
  joined_another_org: "The person joined another organisation",
  member_removed: "The person was removed",
  replaced: "Replaced by a newer link",
  creator_lost_admin: "Its creator is no longer an Admin",
  auth_error: "The password could not be changed",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,200}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function showValue(kind: Kind, value: unknown, locale: string | undefined): string | null {
  switch (kind) {
    case "uuid":
      return typeof value === "string" && UUID.test(value) ? value : null;
    case "userId":
      return typeof value === "string" && USER_ID.test(value) ? value : null;
    case "role":
      return typeof value === "string" && (ROLE_NAMES as readonly string[]).includes(value)
        ? roleLabel(value as (typeof ROLE_NAMES)[number])
        : null;
    case "timestamp":
      return typeof value === "string" && ISO_UTC.test(value) && !Number.isNaN(Date.parse(value))
        ? formatDateTime(value, locale)
        : null;
    case "count":
      return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 1e9
        ? String(value)
        : null;
    case "reason":
      return typeof value === "string" && Object.hasOwn(REASONS, value)
        ? (REASONS[value] as string)
        : null;
  }
}

export interface AuditDetail {
  side: "before" | "after";
  label: string;
  text: string;
}

/** The allowlisted, checked keys of an entry's `before` and `after`, in a stable order. Never the raw records. */
export function auditDetails(entry: AuditEntry, locale?: string): AuditDetail[] {
  const out: AuditDetail[] = [];
  for (const side of ["before", "after"] as const) {
    const record = entry[side];
    if (record === null || typeof record !== "object") continue;
    for (const key of Object.keys(KEYS)) {
      if (!Object.hasOwn(record, key)) continue;
      const rule = KEYS[key] as { label: string; kind: Kind };
      const text = showValue(rule.kind, record[key], locale);
      if (text !== null) out.push({ side, label: rule.label, text });
    }
  }
  return out;
}

/** "System" for an entry written by a database function with no person, else the id of the person who acted. */
export function actorText(actorUserId: string | null): string {
  if (actorUserId === null) return "System";
  return USER_ID.test(actorUserId) ? actorUserId : "Unknown";
}
