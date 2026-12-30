// Creating, listing and revoking invitations (P1-08, ADR 0024, ADR 0025). Each function runs inside `ctx.withOrg`, so
// every statement is limited to one organisation by row-level security, and the audit row is saved or rolled back
// together with the change (a failed audit insert fails the whole request: there is no catch here).
//
// What is stored: the SHA-256 of the token (never the token), the invited email in lower case (the audit log never
// gets it), the role, the expiry (7 days from the injected clock) and the creating Admin's user id from the session.
//
// Status of an invitation, computed when it is read: accepted (accepted_at is set), else revoked (revoked_at is set),
// else expired (expires_at is not after the injected clock), else pending. Precedence is in that order, so an
// invitation that was revoked and has also expired reads as revoked.
import {
  type CreateInvitationResponse,
  type InvitationListResponse,
  type InvitationStatus,
  type RevokeInvitationResponse,
} from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { can, isRole, type Role } from "@partnersync/domain";
import { decodeCursor, encodeCursor } from "../audit/read.js";
import { writeAudit, type AuditContext } from "../audit/write.js";
import { ApiError, notFound } from "../errors.js";
import { hashInvitationToken, invitationExpiry, newInvitationToken } from "./token.js";

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

const asRole = (value: string): Role => {
  // A role the code does not know is a broken database, not a reason to guess: fail closed (500).
  if (!isRole(value)) throw new Error("invitations holds an unknown role");
  return value;
};

/**
 * The actor's role, read again INSIDE the transaction with a share lock on their membership row. The pipeline checked
 * the role before the transaction started; a demotion or removal (members/manage.ts locks the Admin rows FOR UPDATE and
 * then revokes the invitations the person created) may have committed since. With the lock one of two things holds:
 * the demotion committed first (this request sees the new role and is refused), or this transaction holds the lock
 * and the demotion waits until the new invitation is committed and then revokes it with the others. Either way an
 * invitation never outlives its creator's Admin role. A member who was removed gets 404, one who lost the
 * permission 403 (the same answers as the pipeline).
 */
async function assertStillAllowed(
  tx: Tx,
  ctx: AuditContext,
  action: "member.invite" | "invitation.revoke",
): Promise<void> {
  const { rows } = await tx.query<{ role: string }>(
    "select role from ps_app.memberships where user_id = $1 for share",
    [ctx.actorUserId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound();
  if (!can(asRole(row.role), action)) {
    throw new ApiError("forbidden", "You do not have permission to do this");
  }
}

/** POST /v1/invitations. Returns the token: this is the only place it ever leaves the server. */
export async function createInvitation(
  tx: Tx,
  ctx: AuditContext,
  input: { email: string; role: Role },
  now: Date,
): Promise<CreateInvitationResponse> {
  await assertStillAllowed(tx, ctx, "member.invite");
  const token = newInvitationToken();
  const expiresAt = invitationExpiry(now);
  const { rows } = await tx.query<{ id: string }>(
    `insert into ps_app.invitations
       (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
     values ($1::uuid, $2, $3, $4, $5, $6::timestamptz)
     returning id`,
    [
      ctx.organizationId,
      input.email,
      input.role,
      hashInvitationToken(token),
      ctx.actorUserId,
      expiresAt.toISOString(),
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("the invitation insert returned no row");

  // No email, no token, no hash: identifiers, the role and the expiry only (ADR 0015).
  await writeAudit(tx, ctx, {
    action: "invitation.created",
    entityType: "invitation",
    entityId: id,
    after: { invitation_id: id, role: input.role, expires_at: expiresAt.toISOString() },
  });
  return { id, token, role: input.role, expiresAt: expiresAt.toISOString() };
}

export function invitationStatus(
  row: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now: Date,
): InvitationStatus {
  if (row.acceptedAt !== null) return "accepted";
  if (row.revokedAt !== null) return "revoked";
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return "pending";
}

type ListRow = {
  id: string;
  invited_email: string;
  role: string;
  created_by_user_id: string;
  created_at: Date | string;
  expires_at: Date | string;
  accepted_at: Date | string | null;
  revoked_at: Date | string | null;
  created_at_text: string;
};

const asDate = (value: Date | string): Date => new Date(value);
const asDateOrNull = (value: Date | string | null): Date | null =>
  value === null ? null : new Date(value);

/**
 * GET /v1/invitations: newest first by (created_at, id), at most `limit` rows (the caller's schema caps it at 100) and
 * an opaque keyset cursor, the same as the audit log (audit/read.ts). The token and its hash are never selected.
 */
export async function listInvitations(
  tx: Tx,
  organizationId: string,
  options: { limit: number; cursor?: string | undefined },
  now: Date,
): Promise<InvitationListResponse> {
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
  const { rows } = await tx.query<ListRow>(
    `select id, invited_email, role, created_by_user_id, created_at, expires_at, accepted_at, revoked_at,
            to_char(created_at at time zone 'UTC', ${ISO}) as created_at_text
       from ps_app.invitations
      where organization_id = $1::uuid
        and ($2::timestamptz is null or (created_at, id) < ($2::timestamptz, $3::uuid))
      order by created_at desc, id desc
      limit $4::int`,
    [organizationId, cursor?.createdAt ?? null, cursor?.id ?? null, options.limit + 1],
  );
  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1];
  return {
    invitations: page.map((r) => {
      const acceptedAt = asDateOrNull(r.accepted_at);
      const revokedAt = asDateOrNull(r.revoked_at);
      const expiresAt = asDate(r.expires_at);
      return {
        id: r.id,
        email: r.invited_email,
        role: asRole(r.role),
        status: invitationStatus({ acceptedAt, revokedAt, expiresAt }, now),
        createdAt: asDate(r.created_at).toISOString(),
        expiresAt: expiresAt.toISOString(),
        acceptedAt: acceptedAt?.toISOString() ?? null,
        revokedAt: revokedAt?.toISOString() ?? null,
        createdByUserId: r.created_by_user_id,
      };
    }),
    nextCursor:
      rows.length > options.limit && last !== undefined
        ? encodeCursor({ createdAt: last.created_at_text, id: last.id })
        : null,
  };
}

/**
 * POST /v1/invitations/:invitationId/revoke. One conditional UPDATE decides: it changes the row only while it is not
 * accepted and not revoked, so two simultaneous revokes (or a revoke racing an accept, which holds the row lock) cannot
 * both succeed; the loser re-evaluates the condition after the winner commits and finds no row to change.
 *
 * Rules: an unknown id and another organisation's id are the same 404 (row-level security hides the other
 * organisation's row). An accepted or an already revoked invitation is 409 `invitation_not_pending`: revoking is not
 * silently repeated (the end state is the same, but the caller learns nothing changed and no second audit row exists).
 * An invitation that has only expired (never accepted) CAN be revoked: it is harmless and keeps the list honest.
 */
export async function revokeInvitation(
  tx: Tx,
  ctx: AuditContext,
  invitationId: string,
): Promise<RevokeInvitationResponse> {
  await assertStillAllowed(tx, ctx, "invitation.revoke");
  const { rows } = await tx.query<{
    id: string;
    role: string;
    expires_at: string;
    revoked_at: string;
  }>(
    `update ps_app.invitations set revoked_at = now()
      where id = $1::uuid and accepted_at is null and revoked_at is null
      returning id, role,
        to_char(expires_at at time zone 'UTC', ${ISO}) as expires_at,
        to_char(revoked_at at time zone 'UTC', ${ISO}) as revoked_at`,
    [invitationId],
  );
  const row = rows[0];
  if (row === undefined) {
    // Nothing changed: either the invitation is not in this organisation (404) or it is not pending (409).
    const existing = await tx.query("select 1 from ps_app.invitations where id = $1::uuid", [
      invitationId,
    ]);
    if (existing.rows.length === 0) throw notFound();
    throw new ApiError("invitation_not_pending", "This invitation was already accepted or revoked");
  }
  await writeAudit(tx, ctx, {
    action: "invitation.revoked",
    entityType: "invitation",
    entityId: row.id,
    before: { invitation_id: row.id, role: row.role, expires_at: row.expires_at },
    after: { invitation_id: row.id, revoked_at: row.revoked_at },
  });
  return { id: row.id, revokedAt: row.revoked_at };
}
