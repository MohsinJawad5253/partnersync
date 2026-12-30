// Invitation tokens (P1-08, ADR 0004, ADR 0024).
//
// A token is 256 bits from the platform CSPRNG (`crypto.randomBytes`, Node 24), written as URL-safe base64 without
// padding: 43 characters of A-Z a-z 0-9 - _. Only its SHA-256 (32 bytes) is stored (`invitations.token_hash`), so a
// read of the table (a backup, a SQL injection, an Admin with database access) does not give anyone a usable link.
// 256 random bits cannot be guessed; the rate limits on preview and accept are there to slow scripts, not to protect
// the token's secrecy.
// Source: https://nodejs.org/api/crypto.html#cryptorandombytessize-callback (checked 2026-12-30).
import { randomBytes } from "node:crypto";
import { INVITATION_LIFETIME_DAYS } from "@partnersync/contracts";
import { hashInvitationToken } from "../auth/invitation-gate.js";

export const TOKEN_BYTES = 32;

/** 43 URL-safe characters, never padded. */
export function newInvitationToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** The SHA-256 of the token as UTF-8 text: what the database stores and `preview_invitation` looks up. */
export { hashInvitationToken };

/** Expiry: 7 days after `now`, in UTC (a `Date` is an instant, so there is no zone to get wrong). */
export function invitationExpiry(now: Date): Date {
  return new Date(now.getTime() + INVITATION_LIFETIME_DAYS * 24 * 60 * 60 * 1000);
}
