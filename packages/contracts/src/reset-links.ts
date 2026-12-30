// Schemas of the Admin reset-link routes of P1-09 (ADR 0004, ADR 0025). Pure: Zod schemas and constants only.
//
// A reset link is the composite token `<organisation id>.<link id>.<secret>`. It appears in exactly one response (the one
// that creates the link) and in request BODIES (the use route), never in a URL, so it cannot land in an access log, a
// browser history or a Referer header. Only the SHA-256 of the secret is stored.
import { z } from "zod";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * The longest token or password the API reads at all. A real token is 36 + 1 + 36 + 1 + 24 = 98 characters, a password
 * is at most 128 (the Better Auth setting); anything longer is refused before it is looked at.
 */
export const RESET_TOKEN_MAX_LENGTH = 256;
export const RESET_PASSWORD_INPUT_MAX_LENGTH = 1024;

/** POST /v1/members/:userId/reset-links answers 201 with this. The token is returned this once and never again. */
export const createResetLinkResponseSchema = z.strictObject({
  id: uuid,
  /** `<organisation id>.<link id>.<secret>`. Shown once; only the hash of the secret is stored. */
  token: z.string(),
  /** UTC, ISO 8601. */
  expiresAt: z.string(),
});
export type CreateResetLinkResponse = z.infer<typeof createResetLinkResponseSchema>;

/**
 * POST /v1/reset-links/use. The password rules (length) are applied by the handler AFTER the link has been checked, so
 * a weak password is a 400 that does not consume the link and does not tell an outsider anything about the link.
 */
export const useResetLinkBodySchema = z.strictObject({
  token: z.string().min(1).max(RESET_TOKEN_MAX_LENGTH),
  newPassword: z.string().min(1).max(RESET_PASSWORD_INPUT_MAX_LENGTH),
});
export type UseResetLinkBody = z.input<typeof useResetLinkBodySchema>;
