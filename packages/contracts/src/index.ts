// Shared API contracts (P1-05). Pure: Zod schemas and constants only, no I/O.
//
// Zod 4.6.7. Source for the API used here (z.enum, z.object, z.infer): https://zod.dev/api (checked 2026-12-30).
import { z } from "zod";

export * from "./audit.js";
export * from "./identity.js";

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
  payload_too_large: 413,
  rate_limited: 429,
  internal: 500,
});

export const errorCodeSchema = z.enum(ERROR_CODES);

/** Every failure body: `{ "error": { "code", "message", "requestId" } }`. The message never holds a token, password, cookie or full email. */
export const errorBodySchema = z.strictObject({
  error: z.strictObject({
    code: errorCodeSchema,
    message: z.string(),
    requestId: z.string(),
  }),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

export const healthResponseSchema = z.strictObject({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
