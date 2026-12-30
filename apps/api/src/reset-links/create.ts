// Creating an Admin reset link (P1-09, ADR 0004 condition 3, ADR 0025 "Reset links"). There is no email: the link is
// returned once, in the response, and only the SHA-256 of its secret is stored.
//
// The order of events, and why:
//   1. Find the target among the members of THIS organisation (`ps_identity.list_org_members` also hands us the email that
//      Better Auth needs). Someone who is not a member of this organisation, and an unknown id, are the same 404.
//   2. The target must belong to exactly one organisation, this one (`ps_identity.list_my_memberships`). A person in several
//      organisations, and the Admin picking themselves, get ONE refusal (409 `reset_not_allowed`, one message), so the
//      refusal does not reveal that the person belongs to another organisation. Both checks run for every request.
//   3. Better Auth issues the token (`requestResetToken`, server side: the public routes stay disabled). It happens BEFORE
//      our transaction because Better Auth writes its own verification row in its own database. If our transaction then
//      fails (a lost race, the audit insert), the token simply expires unused (one hour) and nobody ever sees it.
//   4. One transaction in the organisation: re-read the caller's role under a share lock on the Admin rows (the same locking
//      discipline as members/manage.ts, so a demotion cannot slip a link through and the two cannot deadlock), lock the
//      target's membership, repeat the single-organisation check, cancel the person's open links (reason `replaced`), insert
//      the new link and write `reset_link.created`. The audit row is saved or rolled back with the link.
// The secret is held in a local variable for the length of this call and in the response body. It is never logged, never
// stored and never put in an error.
import type { CreateResetLinkResponse } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { can, isRole } from "@partnersync/domain";
import { RESET_TOKEN_LIFETIME_SECONDS, requestResetToken } from "../auth/reset-token.js";
import { writeAudit } from "../audit/write.js";
import type { AppDeps } from "../deps.js";
import { ApiError, notFound } from "../errors.js";
import type { OrgContext } from "../pipeline.js";
import { cancelOpenLinksOfUser } from "./cancel.js";
import { formatResetToken, hashSecret, SECRET_PATTERN } from "./token.js";

/** The one refusal. Its message must stay free of any reason. */
export const resetNotAllowed = (): ApiError =>
  new ApiError("reset_not_allowed", "A reset link cannot be created for this person");

/** True when `userId` has exactly one membership and it is in `organizationId`. */
export async function belongsOnlyTo(
  query: Pick<Tx, "query">,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  const { rows } = await query.query<{ organization_id: string }>(
    "select organization_id from ps_identity.list_my_memberships($1)",
    [userId],
  );
  return rows.length === 1 && rows[0]?.organization_id === organizationId;
}

/** Locks the Admin rows (share, ordered by id) and re-reads the caller's role. 404 if gone, 403 if no longer allowed. */
async function assertCallerStillMayCreate(tx: Tx, ctx: OrgContext): Promise<void> {
  await tx.query("select id from ps_app.memberships where role = 'admin' order by id for share");
  const { rows } = await tx.query<{ role: string }>(
    "select role from ps_app.memberships where user_id = $1",
    [ctx.actorUserId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound();
  if (!isRole(row.role)) throw new Error("memberships holds an unknown role");
  if (!can(row.role, "reset_link.create")) {
    throw new ApiError("forbidden", "You do not have permission to do this");
  }
}

/** POST /v1/members/:userId/reset-links. `ctx` is the verified caller (session, header, membership, permission). */
export async function createResetLink(
  deps: AppDeps,
  ctx: OrgContext,
  targetUserId: string,
): Promise<CreateResetLinkResponse> {
  // 1. The target is a member of this organisation (the caller's own membership is checked by the function as well).
  const members = await deps.db.query<{ user_id: string; email: string }>(
    "select user_id, email from ps_identity.list_org_members($1, $2)",
    [ctx.actorUserId, ctx.organizationId],
  );
  const target = members.rows.find((m) => m.user_id === targetUserId);
  if (target === undefined) throw notFound();

  // 2. One refusal for "several organisations" and "yourself". Both questions are always asked.
  const onlyHere = await belongsOnlyTo(deps.db, targetUserId, ctx.organizationId);
  const self = targetUserId === ctx.actorUserId;
  if (!onlyHere || self) throw resetNotAllowed();

  // 3. Better Auth issues the token. The secret never leaves this function except in the response.
  const secret = await requestResetToken(deps.auth, target.email);
  if (secret === null || !SECRET_PATTERN.test(secret)) {
    // A broken library or a vanished user, not a client mistake: fail closed without echoing anything.
    throw new Error("Better Auth did not issue a usable reset token");
  }
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + RESET_TOKEN_LIFETIME_SECONDS * 1000);

  // 4. The change and its audit rows, one transaction.
  return deps.db.withOrg(ctx.organizationId, async (tx) => {
    await assertCallerStillMayCreate(tx, ctx);

    const found = await tx.query<{ id: string }>(
      "select id from ps_app.memberships where user_id = $1 for share",
      [targetUserId],
    );
    const membershipId = found.rows[0]?.id;
    if (membershipId === undefined) throw notFound(); // removed since step 1
    // Two simultaneous creates for the same person run one after the other, so "replace the old link" is exact.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [membershipId]);
    // The same rule again, now that the membership row is locked (a person who joined another organisation meanwhile).
    if (!(await belongsOnlyTo(tx, targetUserId, ctx.organizationId))) throw resetNotAllowed();

    await cancelOpenLinksOfUser(tx, ctx, targetUserId, "replaced", now);

    const inserted = await tx.query<{ id: string }>(
      `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
       values ($1::uuid, $2::uuid, $3, $4::timestamptz, $5)
       returning id`,
      [
        ctx.organizationId,
        membershipId,
        ctx.actorUserId,
        expiresAt.toISOString(),
        hashSecret(secret),
      ],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("the reset link insert returned no row");

    // Identifiers and the expiry only: no token, no hash, no email (ADR 0015).
    await writeAudit(tx, ctx, {
      action: "reset_link.created",
      entityType: "reset_link",
      entityId: id,
      after: {
        reset_link_id: id,
        membership_id: membershipId,
        expires_at: expiresAt.toISOString(),
      },
    });
    return {
      id,
      token: formatResetToken(ctx.organizationId, id, secret),
      expiresAt: expiresAt.toISOString(),
    };
  });
}
