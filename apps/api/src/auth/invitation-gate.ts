// The sign-up gate for SIGNUP_MODE=invitation (ADR 0004 condition 4, ADR 0025 "Sign-up").
//
// The gate only VALIDATES. It never consumes the invitation: `accept_invitation` does that atomically (P1-08). It asks
// the database function `ps_identity.preview_invitation(token_hash)` (ADR 0024, executable by the app role) whether the
// token is valid (exists, not expired, revoked or used) and compares the masked email of the invitation with the
// masked email of the person signing up. Why masked and not exact: preview_invitation never returns the full email
// (ADR 0025 explains the limit and the proposed fix, which needs the owner's yes). The exact comparison happens in
// `accept_invitation` (`email_mismatch`).
//
// The token travels in the header `x-invitation-token` (a body field cannot carry it: Better Auth's sign-up body schema
// is fixed). It is hashed here with SHA-256 and only the hash leaves this module. It is never logged.
import { createHash } from "node:crypto";
import type { Db } from "@partnersync/db";

export const INVITATION_HEADER = "x-invitation-token";

/** Longest header value we look at. A real token is 43 characters (256 bits as base64url). */
const MAX_TOKEN_LENGTH = 256;

/**
 * The masking of preview_invitation (migration 0004): the first character, three stars, then the "@" and the domain.
 * Compared in lower case: invitation matching is case-insensitive (task P1-03).
 */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at < 1) return "";
  const first = Array.from(email)[0] ?? "";
  return `${first}***${email.slice(at)}`.toLowerCase();
}

export function hashInvitationToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export type InvitationCheck = (token: string | null, email: string) => Promise<boolean>;

/**
 * Returns the check used by the Better Auth hook. It resolves to `false` (never throws a message that could carry the
 * token) when the header is missing, malformed, unknown, expired, revoked, used or for a different masked email.
 */
export function createInvitationCheck(db: Pick<Db, "query">): InvitationCheck {
  return async (token, email) => {
    if (token === null || token === "" || token.length > MAX_TOKEN_LENGTH) return false;
    const { rows } = await db.query<{ masked_email: string }>(
      "select masked_email from ps_identity.preview_invitation($1)",
      [hashInvitationToken(token)],
    );
    const row = rows[0];
    if (row === undefined) return false;
    const masked = maskEmail(email);
    return masked !== "" && row.masked_email.toLowerCase() === masked;
  };
}
