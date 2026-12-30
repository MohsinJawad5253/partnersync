import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  AUDIT_ACTION_ENTITY,
  AUDIT_ENTITY_TYPES,
  auditEntrySchema,
  auditLogQuerySchema,
  ERROR_CODES,
  ERROR_STATUS,
  ORGANIZATION_HEADER,
  errorBodySchema,
  healthResponseSchema,
} from "./index.js";

describe("contracts", () => {
  it("names the organisation header", () => {
    expect(ORGANIZATION_HEADER).toBe("X-Organization-Id");
  });

  it("gives every error code an HTTP status and nothing else", () => {
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...ERROR_CODES].sort());
    for (const status of Object.values(ERROR_STATUS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it("accepts the documented error body and rejects extra or unknown fields", () => {
    const ok = { error: { code: "not_found", message: "Not found", requestId: "abc12345" } };
    expect(errorBodySchema.safeParse(ok).success).toBe(true);
    expect(errorBodySchema.safeParse({ error: { ...ok.error, code: "made_up" } }).success).toBe(
      false,
    );
    expect(errorBodySchema.safeParse({ error: { ...ok.error, stack: "x" } }).success).toBe(false);
    expect(errorBodySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("an error body may carry string details (already_member) and nothing else extra", () => {
    const body = {
      error: {
        code: "already_member",
        message: "You already belong to this organisation",
        requestId: "abc12345",
        details: { organizationId: "11111111-1111-4111-8111-111111111111", role: "viewer" },
      },
    };
    expect(errorBodySchema.safeParse(body).success).toBe(true);
    expect(errorBodySchema.safeParse({ error: { ...body.error, details: { n: 1 } } }).success).toBe(
      false,
    );
  });

  it("the invitation error codes have the documented statuses", () => {
    expect(ERROR_STATUS).toMatchObject({
      invitation_not_pending: 409,
      invitation_used: 409,
      already_member: 409,
      invitation_expired: 410,
      invitation_revoked: 410,
      invitation_email_mismatch: 403,
    });
  });

  it("the audit catalogue lists each action once, with one of the known entity types", () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    for (const action of AUDIT_ACTIONS) {
      expect(AUDIT_ENTITY_TYPES).toContain(AUDIT_ACTION_ENTITY[action]);
    }
  });

  it("the audit-log query defaults to 50, caps at 100 and refuses unknown filters and fields", () => {
    expect(auditLogQuerySchema.parse({}).limit).toBe(50);
    expect(auditLogQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    for (const bad of [{ limit: "0" }, { limit: "101" }, { limit: "1.5" }, { limit: "x" }]) {
      expect(auditLogQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(auditLogQuerySchema.safeParse({ action: "member.added" }).success).toBe(true);
    expect(auditLogQuerySchema.safeParse({ action: "made.up" }).success).toBe(false);
    expect(auditLogQuerySchema.safeParse({ entityType: "organization" }).success).toBe(true);
    expect(auditLogQuerySchema.safeParse({ entityType: "table" }).success).toBe(false);
    expect(auditLogQuerySchema.safeParse({ organizationId: "x" }).success).toBe(false);
    expect(
      auditLogQuerySchema.safeParse({ action: ["member.added", "member.removed"] }).success,
    ).toBe(false);
  });

  it("an audit entry has a fixed shape with a UTC time and primitive snapshot values only", () => {
    const entry = {
      id: "33333333-3333-4333-8333-333333333333",
      action: "member.added",
      entityType: "membership",
      entityId: "44444444-4444-4444-8444-444444444444",
      actorUserId: "u1",
      before: null,
      after: { role: "viewer", count: 1, flag: true, none: null },
      createdAt: "2026-12-30T10:00:00.123456Z",
    };
    expect(auditEntrySchema.safeParse(entry).success).toBe(true);
    expect(
      auditEntrySchema.safeParse({ ...entry, createdAt: "2026-12-30T10:00:00+05:30" }).success,
    ).toBe(false);
    expect(auditEntrySchema.safeParse({ ...entry, after: { nested: { a: 1 } } }).success).toBe(
      false,
    );
    expect(auditEntrySchema.safeParse({ ...entry, extra: 1 }).success).toBe(false);
  });

  it("accepts only status ok for health", () => {
    expect(healthResponseSchema.safeParse({ status: "ok" }).success).toBe(true);
    expect(healthResponseSchema.safeParse({ status: "down" }).success).toBe(false);
  });
});
