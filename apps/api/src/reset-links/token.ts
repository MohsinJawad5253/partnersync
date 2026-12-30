// The composite reset-link token (P1-09, ADR 0025 "Reset links").
//
//   <organisation id>.<link id>.<secret>
//
// - The organisation id and the link id say where to look; they are not secret and prove nothing. The secret is the token
//   Better Auth issued for the person (`auth.api.requestPasswordReset`, captured in memory by auth/reset-token.ts).
// - Only SHA-256(secret) is stored (`reset_links.token_hash`, migration 0007). The secret itself is never stored: not in
//   our table, not in the audit log, not in a log line. Better Auth keeps its own copy of the token, hashed
//   (`verification.storeIdentifier: "hashed"`, ADR 0004 condition 1).
// - The three parts are separated by a dot and each part's alphabet has no dot, so the split is unambiguous.
// - Anything that does not have exactly this shape is "invalid", never an error that says what is wrong with it.
import { createHash, timingSafeEqual } from "node:crypto";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * Better Auth's reset token is 24 characters of A-Z a-z 0-9 (`generateId(24)`, better-auth 1.7.32 password.mjs, read
 * 2026-12-30). The shape here is a little wider (16 to 128 URL-safe characters) so a library change of the length does not
 * silently break every link; the create route refuses to issue a link for a secret outside this shape.
 */
export const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN = new RegExp(`^(${UUID})\\.(${UUID})\\.([A-Za-z0-9_-]{16,128})$`);

export interface ParsedResetToken {
  readonly organizationId: string;
  readonly linkId: string;
  readonly secret: string;
}

export function formatResetToken(organizationId: string, linkId: string, secret: string): string {
  return `${organizationId}.${linkId}.${secret}`;
}

/** The three parts, or null for anything that is not exactly the format (case-sensitive, no whitespace). */
export function parseResetToken(value: string): ParsedResetToken | null {
  const match = TOKEN.exec(value);
  if (match === null) return null;
  const [, organizationId, linkId, secret] = match;
  if (organizationId === undefined || linkId === undefined || secret === undefined) return null;
  return { organizationId, linkId, secret };
}

/** SHA-256 of the secret as UTF-8 text: 32 bytes, what `reset_links.token_hash` holds. */
export function hashSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

/** Constant-time comparison of two hashes (different lengths are simply unequal). */
export function hashesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
