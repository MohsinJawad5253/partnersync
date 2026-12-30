// Changing a member's role and removing a member (P1-07, ADR 0024, ADR 0025). One transaction each, run by the
// caller through `ctx.withOrg`, so every statement here is limited to one organisation by row-level security and the
// audit rows are saved or rolled back together with the change.
//
// The last-Admin guard (race-safe, READ COMMITTED):
//   1. Lock every Admin membership row of the organisation (`select ... for update`, ordered by id, so two
//      transactions that want the same rows take them in the same order and cannot deadlock). A second change that
//      touches an Admin waits here until the first one has committed or rolled back.
//   2. Only THEN count the Admins, in a separate statement. In READ COMMITTED every statement takes a new snapshot,
//      so this count sees what the first transaction committed while we waited. (Counting in the same statement as
//      the lock, or before it, would count rows that are about to disappear.)
//   3. Refuse with 409 `last_admin` when the change would leave the organisation without an Admin.
// Every member change takes the lock, not only the ones that touch an Admin: the caller read the target and its own
// role before the lock, and either may have changed while this request waited. So after the lock the actor is read
// again (a removed actor gets 404, one who is no longer allowed 403) and the target is read again and locked.
// Rows of other organisations are never visible here (row-level security), so another organisation's user is 404.
//
// Removing or demoting an Admin revokes the pending invitations that person created in this organisation, with one
// audit row each, and the member row's audit entry records how many.
import type { Tx } from "@partnersync/db";
import { can, isRole, type Role } from "@partnersync/domain";
import { writeAudit, type AuditContext } from "../audit/write.js";
import { ApiError, notFound } from "../errors.js";
import { cancelOpenLinksCreatedBy, cancelOpenLinksOfUser } from "../reset-links/cancel.js";

type MemberAction = "member.change_role" | "member.remove";

interface Target {
  membershipId: string;
  userId: string;
  role: Role;
}

const asRole = (value: string): Role => {
  // A role the code does not know is a broken database, not a reason to guess: fail closed (500).
  if (!isRole(value)) throw new Error("memberships holds an unknown role");
  return value;
};

/** Steps 1 and 2 of the guard plus the rereads. Returns the target (locked) and the number of Admins. */
async function lockAndLoad(
  tx: Tx,
  ctx: AuditContext,
  action: MemberAction,
  targetUserId: string,
): Promise<{ target: Target; adminCount: number }> {
  // 1. Lock the Admin rows. Nothing is decided yet.
  await tx.query("select id from ps_app.memberships where role = 'admin' order by id for update");

  // The actor, again: the pipeline checked it before this transaction started.
  const actor = await tx.query<{ role: string }>(
    "select role from ps_app.memberships where user_id = $1",
    [ctx.actorUserId],
  );
  const actorRow = actor.rows[0];
  if (actorRow === undefined) throw notFound();
  if (!can(asRole(actorRow.role), action)) {
    throw new ApiError("forbidden", "You do not have permission to do this");
  }

  // The target, locked (a non-Admin target is not covered by the Admin lock). Another organisation's user and an
  // unknown user both give no row: the same 404.
  const found = await tx.query<{ id: string; user_id: string; role: string }>(
    "select id, user_id, role from ps_app.memberships where user_id = $1 for update",
    [targetUserId],
  );
  const row = found.rows[0];
  if (row === undefined) throw notFound();

  // 2. Count, in a statement of its own.
  const counted = await tx.query<{ n: number }>(
    "select count(*)::int as n from ps_app.memberships where role = 'admin'",
  );
  return {
    target: { membershipId: row.id, userId: row.user_id, role: asRole(row.role) },
    adminCount: counted.rows[0]?.n ?? 0,
  };
}

interface RevokedInvitation {
  id: string;
  role: string;
  expiresAt: string;
  revokedAt: string;
}

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** Revokes the pending invitations created by `userId` in this organisation and writes one audit row each. */
async function revokeInvitationsOf(tx: Tx, ctx: AuditContext, userId: string): Promise<number> {
  const { rows } = await tx.query<{
    id: string;
    role: string;
    expires_at: string;
    revoked_at: string;
  }>(
    `update ps_app.invitations set revoked_at = now()
     where created_by_user_id = $1 and accepted_at is null and revoked_at is null
     returning id, role,
       to_char(expires_at at time zone 'UTC', ${ISO}) as expires_at,
       to_char(revoked_at at time zone 'UTC', ${ISO}) as revoked_at`,
    [userId],
  );
  const revoked: RevokedInvitation[] = rows
    .map((r) => ({ id: r.id, role: r.role, expiresAt: r.expires_at, revokedAt: r.revoked_at }))
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const inv of revoked) {
    await writeAudit(tx, ctx, {
      action: "invitation.revoked_creator_lost_admin",
      entityType: "invitation",
      entityId: inv.id,
      before: {
        invitation_id: inv.id,
        role: inv.role,
        expires_at: inv.expiresAt,
        created_by_user_id: userId,
      },
      after: { invitation_id: inv.id, revoked_at: inv.revokedAt },
    });
  }
  return revoked.length;
}

// Links the Admin created (reset-links/cancel.ts `cancelOpenLinksCreatedBy`, reason `creator_lost_admin`): the create route
// reads the caller's role again under a share lock on the Admin rows (reset-links/create.ts, the same lock order as
// `lockAndLoad` below), so a link is either created before this transaction holds the Admin rows (and is cancelled here)
// or after it committed (and is refused: 403 or 404). A link never outlives its creator's Admin role.

export interface RoleChange {
  userId: string;
  role: Role;
  changed: boolean;
}

/** PATCH /v1/members/:userId. Runs inside `ctx.withOrg`. */
export async function changeMemberRole(
  tx: Tx,
  ctx: AuditContext,
  targetUserId: string,
  newRole: Role,
  now: Date,
): Promise<RoleChange> {
  const { target, adminCount } = await lockAndLoad(tx, ctx, "member.change_role", targetUserId);
  // The same role again: nothing to write, no audit row.
  if (target.role === newRole) return { userId: target.userId, role: newRole, changed: false };

  const losesAdmin = target.role === "admin" && newRole !== "admin";
  if (losesAdmin && adminCount <= 1) {
    throw new ApiError("last_admin", "The organisation must keep at least one Admin");
  }

  const updated = await tx.query("update ps_app.memberships set role = $1 where id = $2", [
    newRole,
    target.membershipId,
  ]);
  if (updated.rowCount !== 1) throw new Error("the role update did not change exactly one row");

  const revoked = losesAdmin ? await revokeInvitationsOf(tx, ctx, target.userId) : null;
  const createdLinks = losesAdmin
    ? await cancelOpenLinksCreatedBy(tx, ctx, target.userId, now)
    : null;
  await writeAudit(tx, ctx, {
    action: "member.role_changed",
    entityType: "membership",
    entityId: target.membershipId,
    before: { membership_id: target.membershipId, user_id: target.userId, role: target.role },
    after: {
      membership_id: target.membershipId,
      user_id: target.userId,
      role: newRole,
      ...(revoked === null ? {} : { invitations_revoked: revoked }),
      ...(createdLinks === null ? {} : { reset_links_cancelled_as_creator: createdLinks }),
    },
  });
  return { userId: target.userId, role: newRole, changed: true };
}

/** DELETE /v1/members/:userId. Runs inside `ctx.withOrg`. */
export async function removeMember(
  tx: Tx,
  ctx: AuditContext,
  targetUserId: string,
  now: Date,
): Promise<void> {
  const { target, adminCount } = await lockAndLoad(tx, ctx, "member.remove", targetUserId);
  if (target.role === "admin" && adminCount <= 1) {
    throw new ApiError("last_admin", "The organisation must keep at least one Admin");
  }
  const isAdmin = target.role === "admin";

  // The links the removed Admin CREATED are cancelled (they stay in the table, cancelled, one audit row each).
  const createdLinks = isAdmin ? await cancelOpenLinksCreatedBy(tx, ctx, target.userId, now) : null;
  // The open links FOR the removed person: cancelled with one audit row each BEFORE the delete takes the rows along
  // (ON DELETE CASCADE, migration 0006), so the audit log keeps what the cascade removes.
  const linksCancelled = await cancelOpenLinksOfUser(tx, ctx, target.userId, "member_removed", now);

  const revoked = isAdmin ? await revokeInvitationsOf(tx, ctx, target.userId) : 0;

  const deleted = await tx.query("delete from ps_app.memberships where id = $1", [
    target.membershipId,
  ]);
  if (deleted.rowCount !== 1) throw new Error("the member delete did not remove exactly one row");

  await writeAudit(tx, ctx, {
    action: "member.removed",
    entityType: "membership",
    entityId: target.membershipId,
    before: { membership_id: target.membershipId, user_id: target.userId, role: target.role },
    after: {
      invitations_revoked: revoked,
      reset_links_cancelled: linksCancelled,
      ...(createdLinks === null ? {} : { reset_links_cancelled_as_creator: createdLinks }),
    },
  });
}
