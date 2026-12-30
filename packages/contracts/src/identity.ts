// Schemas of the identity routes of P1-07 (me, organisations, members). Pure: Zod schemas and constants only.
//
// The four roles are listed here again (contracts has no dependency on packages/domain). A test in apps/api compares
// the list with `ROLES` from the domain package, so the two cannot drift apart.
import { z } from "zod";

export const ROLE_NAMES = ["admin", "program_manager", "finance", "viewer"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];
export const roleSchema = z.enum(ROLE_NAMES);

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * A Better Auth user id in a path: 1 to 200 characters of letters, digits, `_` and `-` (the same shape the audit log
 * accepts for a user id). No slash, no dot, no space, so it cannot reach another route or smuggle anything into a log.
 */
export const userIdParamSchema = z.strictObject({
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
});

/** GET /v1/me: the caller and nobody else. */
export const meResponseSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

/** GET /v1/organizations: the organisations of the caller, with the caller's role in each. */
export const organizationsResponseSchema = z.strictObject({
  organizations: z.array(z.strictObject({ id: uuid, name: z.string(), role: roleSchema })),
});
export type OrganizationsResponse = z.infer<typeof organizationsResponseSchema>;

/** GET /v1/organization: the organisation named by the header, and the caller's role in it. */
export const organizationResponseSchema = z.strictObject({
  organization: z.strictObject({ id: uuid, name: z.string() }),
  role: roleSchema,
});
export type OrganizationResponse = z.infer<typeof organizationResponseSchema>;

/** GET /v1/members: every member of the organisation (Admin only). */
export const memberSchema = z.strictObject({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: roleSchema,
  /** UTC, ISO 8601. */
  joinedAt: z.string(),
});
export const membersResponseSchema = z.strictObject({ members: z.array(memberSchema) });
export type MembersResponse = z.infer<typeof membersResponseSchema>;

/** PATCH /v1/members/:userId. The target comes from the path and the new role from the body, nothing else. */
export const changeRoleBodySchema = z.strictObject({ role: roleSchema });
export type ChangeRoleBody = z.infer<typeof changeRoleBodySchema>;

export const changeRoleResponseSchema = z.strictObject({
  userId: z.string(),
  role: roleSchema,
  /** False when the member already had that role: nothing was written, no audit row. */
  changed: z.boolean(),
});
export type ChangeRoleResponse = z.infer<typeof changeRoleResponseSchema>;
