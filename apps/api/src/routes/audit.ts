// The audit-log read endpoint (P1-10). Writing goes through audit/write.ts from the routes that change things.
import { auditLogQuerySchema, auditLogResponseSchema } from "@partnersync/contracts";
import { readAuditPage } from "../audit/read.js";
import { defineRoute } from "./declare.js";

export const listAuditLog = defineRoute({
  method: "get",
  path: "/v1/audit-log",
  summary: "The organisation's audit log, newest first, with cursor pagination. Admin only.",
  auth: "org",
  permission: "audit_log.read",
  query: auditLogQuerySchema,
  response: auditLogResponseSchema,
  handler: (ctx) =>
    ctx.withOrg((tx) =>
      readAuditPage(tx, ctx.org.organizationId, {
        limit: ctx.query.limit,
        cursor: ctx.query.cursor,
        action: ctx.query.action,
        entityType: ctx.query.entityType,
      }),
    ),
});
