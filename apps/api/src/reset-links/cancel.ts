// Cancelling the open reset links of one person in one organisation (P1-09). Runs inside `ctx.withOrg`, so every
// statement is limited to that organisation by row-level security, and each cancelled link gets its audit row in the same
// transaction (a failed audit insert fails the whole change: there is no catch here).
//
// "Open" means: not used, not cancelled and not expired by the application clock `now`. An expired link cannot be used
// anyway, and leaving it alone keeps the audit log free of rows that change nothing.
import type { Tx } from "@partnersync/db";
import { writeAudit, type AuditContext } from "../audit/write.js";
import type { RESET_LINK_CANCEL_REASONS } from "../audit/catalogue.js";

export type CancelReason = (typeof RESET_LINK_CANCEL_REASONS)[number];

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/**
 * Sets `cancelled_at` on every open link of the person's membership in this organisation and writes one
 * `reset_link.cancelled` row per link (the actor is `ctx.actorUserId`: the Admin who replaced the link, or the person who
 * joined another organisation). Returns the number of links cancelled.
 */
export async function cancelOpenLinksOfUser(
  tx: Tx,
  ctx: AuditContext,
  userId: string,
  reason: CancelReason,
  now: Date,
): Promise<number> {
  const { rows } = await tx.query<{ id: string; membership_id: string; cancelled_at: string }>(
    `update ps_app.reset_links l set cancelled_at = now()
       from ps_app.memberships m
      where m.id = l.membership_id and m.organization_id = l.organization_id and m.user_id = $1
        and l.used_at is null and l.cancelled_at is null and l.expires_at > $2::timestamptz
      returning l.id, l.membership_id,
        to_char(l.cancelled_at at time zone 'UTC', ${ISO}) as cancelled_at`,
    [userId, now.toISOString()],
  );
  const cancelled = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  for (const link of cancelled) {
    await writeAudit(tx, ctx, {
      action: "reset_link.cancelled",
      entityType: "reset_link",
      entityId: link.id,
      after: {
        reset_link_id: link.id,
        membership_id: link.membership_id,
        cancelled_at: link.cancelled_at,
        reason,
      },
    });
  }
  return cancelled.length;
}
