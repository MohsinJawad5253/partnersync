// The audit-log catalogue and the read endpoint's schemas (P1-10). Pure: constants and Zod schemas only.
//
// An audit event has a fixed `action` from this list, and each action belongs to exactly one entity type. The API
// (apps/api/src/audit) holds the per-action allowlist of what `before` and `after` may contain; this file holds only
// what clients also need (the names, for filters, and the response shape).
//
// Naming: `<thing>.<what_happened>`, lower-case, dots and underscores. The first three are written by the SQL
// functions of migration 0004 and keep exactly the strings it uses.
import { z } from "zod";

export const AUDIT_ENTITY_TYPES = [
  "organization",
  "membership",
  "invitation",
  "reset_link",
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

/** Every action of the identity phase and the entity type it is about. */
export const AUDIT_ACTION_ENTITY = {
  // Written by ps_identity.create_organization and accept_invitation (migration 0004).
  "organization.created": "organization",
  "member.added": "membership",
  "invitation.accepted": "invitation",
  // Written by the API (P1-07 to P1-09).
  "member.role_changed": "membership",
  "member.removed": "membership",
  "invitation.created": "invitation",
  "invitation.revoked": "invitation",
  "invitation.revoked_creator_lost_admin": "invitation",
  "reset_link.created": "reset_link",
  "reset_link.claimed": "reset_link",
  "reset_link.used": "reset_link",
  "reset_link.failed": "reset_link",
  "reset_link.cancelled": "reset_link",
} as const satisfies Record<string, AuditEntityType>;

export type AuditAction = keyof typeof AUDIT_ACTION_ENTITY;
export type AuditEntityTypeOf<A extends AuditAction> = (typeof AUDIT_ACTION_ENTITY)[A];

export const AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_ENTITY) as [AuditAction, ...AuditAction[]];

export const auditActionSchema = z.enum(AUDIT_ACTIONS);
export const auditEntityTypeSchema = z.enum(AUDIT_ENTITY_TYPES);

export const AUDIT_LOG_DEFAULT_LIMIT = 50;
export const AUDIT_LOG_MAX_LIMIT = 100;

/** `GET /v1/audit-log` query. `cursor` is opaque: pass back the `nextCursor` of the previous page unchanged. */
export const auditLogQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(AUDIT_LOG_MAX_LIMIT).default(AUDIT_LOG_DEFAULT_LIMIT),
  cursor: z.string().min(1).max(200).optional(),
  action: auditActionSchema.optional(),
  entityType: auditEntityTypeSchema.optional(),
});

const auditValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/**
 * One audit row as the API returns it. `action` and `entityType` are plain strings on purpose: reading must never fail
 * because a row was written by a newer or older version. `before` and `after` hold non-personal fields only (ADR 0015).
 */
export const auditEntrySchema = z.strictObject({
  id: z.uuid(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.uuid(),
  actorUserId: z.string().nullable(),
  before: z.record(z.string(), auditValueSchema).nullable(),
  after: z.record(z.string(), auditValueSchema).nullable(),
  /** UTC, ISO 8601 with a `Z`, microsecond precision as stored. */
  createdAt: z.iso.datetime(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const auditLogResponseSchema = z.strictObject({
  items: z.array(auditEntrySchema),
  /** Null on the last page. */
  nextCursor: z.string().nullable(),
});
export type AuditLogResponse = z.infer<typeof auditLogResponseSchema>;
