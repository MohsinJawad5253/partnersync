// Shared API contracts (P1-05). Pure: Zod schemas and constants only, no I/O.
//
// Zod 4.6.7. Source for the API used here (z.enum, z.object, z.infer): https://zod.dev/api (checked 2026-12-30).
import { z } from "zod";

export * from "./audit.js";
export * from "./identity.js";
export * from "./invitations.js";
export * from "./proxy.js";
export * from "./reset-links.js";

/** The only place the API reads the organisation from (ADR 0025, step 2). Never the path, the query or the body. */
export const ORGANIZATION_HEADER = "X-Organization-Id";

/** The request id header, echoed on every response. */
export const REQUEST_ID_HEADER = "X-Request-Id";

/**
 * Stable error codes (ADR 0025). Clients may branch on these; the message is for people and may change.
 * The HTTP status each code is sent with is in ERROR_STATUS.
 */
export const ERROR_CODES = [
  "bad_request",
  "validation_failed",
  "invalid_organization_header",
  "unauthenticated",
  "forbidden",
  "origin_not_allowed",
  "not_found",
  "conflict",
  "last_admin",
  "invitation_not_pending",
  "invitation_expired",
  "invitation_revoked",
  "invitation_used",
  "invitation_email_mismatch",
  "already_member",
  "reset_not_allowed",
  "reset_link_invalid",
  "payload_too_large",
  "rate_limited",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = Object.freeze({
  bad_request: 400,
  validation_failed: 400,
  invalid_organization_header: 400,
  unauthenticated: 401,
  forbidden: 403,
  origin_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  /** The change would leave the organisation without an Admin (P1-07). */
  last_admin: 409,
  /** Revoking an invitation that was already accepted or already revoked (P1-08). */
  invitation_not_pending: 409,
  /** Accepting: the invitation is past its expiry (P1-08). */
  invitation_expired: 410,
  /** Accepting: an Admin revoked the invitation (P1-08). */
  invitation_revoked: 410,
  /** Accepting: someone else already used this invitation (P1-08). */
  invitation_used: 409,
  /** Accepting: the signed-in person's email is not the invited one (P1-08). */
  invitation_email_mismatch: 403,
  /** Accepting: the person already belongs to the organisation (P1-08). The body names it, because they are a member. */
  already_member: 409,
  /**
   * Creating a reset link was refused (P1-09). One answer for every reason (the person belongs to another organisation,
   * or the Admin picked themselves), so the refusal does not reveal that someone belongs to another organisation.
   */
  reset_not_allowed: 409,
  /**
   * Using a reset link failed (P1-09). One answer for every reason (malformed, unknown, wrong secret, used, cancelled,
   * expired, the person is in several organisations or was removed), so nothing tells an outsider why.
   */
  reset_link_invalid: 400,
  payload_too_large: 413,
  rate_limited: 429,
  internal: 500,
});

export const errorCodeSchema = z.enum(ERROR_CODES);

/**
 * Every failure body: `{ "error": { "code", "message", "requestId" } }`. The message never holds a token, password,
 * cookie or full email. `details` is present only where a code says so (`already_member`: organizationId and role).
 */
export const errorBodySchema = z.strictObject({
  error: z.strictObject({
    code: errorCodeSchema,
    message: z.string(),
    requestId: z.string(),
    details: z.record(z.string(), z.string()).optional(),
  }),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

export const healthResponseSchema = z.strictObject({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
