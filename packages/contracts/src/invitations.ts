// Schemas of the invitation routes of P1-08. Pure: Zod schemas and constants only.
//
// The token is 256 random bits as URL-safe base64 without padding (43 characters). It appears in exactly one response
// (the one that creates the invitation) and in request BODIES, never in a URL (so it cannot land in an access log, a
// browser history or a Referer header).
import { z } from "zod";
import { roleSchema } from "./identity.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** How long an invitation lives: 7 days from the moment it is created (the API's clock, UTC). */
export const INVITATION_LIFETIME_DAYS = 7;

/** Longest token the API looks at. A real one is 43 characters; anything longer cannot be one and is not hashed. */
export const INVITATION_TOKEN_MAX_LENGTH = 256;

export const INVITATION_STATUSES = ["pending", "accepted", "revoked", "expired"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
export const invitationStatusSchema = z.enum(INVITATION_STATUSES);

export const INVITATION_LIST_DEFAULT_LIMIT = 50;
export const INVITATION_LIST_MAX_LIMIT = 100;

/**
 * The invited email: trimmed, a real address (ASCII), at most 320 characters, stored and compared in lower case (the
 * database check requires it, and sign-up lower-cases the email of the new account too).
 */
export const invitedEmailSchema = z
  .string()
  .trim()
  .min(3)
  .max(320)
  .pipe(z.email())
  .transform((value) => value.toLowerCase());

/** POST /v1/invitations. The organisation comes from the header and the creator from the session, not from here. */
export const createInvitationBodySchema = z.strictObject({
  email: invitedEmailSchema,
  role: roleSchema,
});
export type CreateInvitationBody = z.input<typeof createInvitationBodySchema>;

/** The one and only time the token is returned. */
export const createInvitationResponseSchema = z.strictObject({
  id: uuid,
  token: z.string(),
  role: roleSchema,
  /** UTC, ISO 8601. */
  expiresAt: z.string(),
});
export type CreateInvitationResponse = z.infer<typeof createInvitationResponseSchema>;

/** GET /v1/invitations query. `cursor` is opaque: pass back the `nextCursor` of the previous page unchanged. */
export const invitationListQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(INVITATION_LIST_MAX_LIMIT)
    .default(INVITATION_LIST_DEFAULT_LIMIT),
  cursor: z.string().min(1).max(200).optional(),
});

export const invitationSchema = z.strictObject({
  id: uuid,
  /** The invited address (lower case). The Admin entered it; it is never the token. */
  email: z.string(),
  role: roleSchema,
  status: invitationStatusSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  acceptedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdByUserId: z.string(),
});
export type Invitation = z.infer<typeof invitationSchema>;

export const invitationListResponseSchema = z.strictObject({
  invitations: z.array(invitationSchema),
  nextCursor: z.string().nullable(),
});
export type InvitationListResponse = z.infer<typeof invitationListResponseSchema>;

/** POST /v1/invitations/:invitationId/revoke. */
export const invitationIdParamSchema = z.strictObject({ invitationId: uuid });

export const revokeInvitationResponseSchema = z.strictObject({
  id: uuid,
  revokedAt: z.string(),
});
export type RevokeInvitationResponse = z.infer<typeof revokeInvitationResponseSchema>;

/** POST /v1/invitations/preview and POST /v1/invitations/accept: the token is in the body, never in the URL. */
export const invitationTokenBodySchema = z.strictObject({
  token: z.string().min(1).max(INVITATION_TOKEN_MAX_LENGTH),
});
export type InvitationTokenBody = z.infer<typeof invitationTokenBodySchema>;

export const invitationPreviewResponseSchema = z.strictObject({
  organizationName: z.string(),
  role: roleSchema,
  /** First character, three stars, then the domain: `a***@example.test`. */
  maskedEmail: z.string(),
  expiresAt: z.string(),
});
export type InvitationPreviewResponse = z.infer<typeof invitationPreviewResponseSchema>;

export const acceptInvitationResponseSchema = z.strictObject({
  organizationId: uuid,
  /** The person's CURRENT role in the organisation (it can differ from the invited role if an Admin changed it). */
  role: roleSchema,
});
export type AcceptInvitationResponse = z.infer<typeof acceptInvitationResponseSchema>;
