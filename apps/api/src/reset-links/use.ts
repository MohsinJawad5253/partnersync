// Using an Admin reset link (P1-09, ADR 0004 condition 3, ADR 0025 "Reset links"). Public route: the secret in the token
// is the credential, so the organisation comes from the token (not from a header) and everything is looked up inside
// `withOrg(<that organisation>)`: row-level security shows only that organisation's rows.
//
// The flow FAILS CLOSED: once the link is spent it can never be spent again, whatever happens afterwards.
//
//   Transaction 1 (validate and CLAIM, committed before Better Auth is called)
//     1. parse     the token must be exactly `<org uuid>.<link uuid>.<secret>`
//     2. load      the link by id (and the membership it belongs to), in the token's organisation
//     3. compare   SHA-256(secret) with `token_hash`, in constant time (a dummy hash when there is no row)
//     4. state     not used, not cancelled, not expired by the application clock (`deps.now()`, the same clock that set
//                  `expires_at`; `used_at` and `cancelled_at` themselves are the database's `now()`)
//     5. recheck   the person must belong to exactly one organisation, THIS one, right now (`list_my_memberships`). This is
//                  the guarantee of the single-organisation rule; cancelling links when someone joins another
//                  organisation (invitations/after-accept.ts) is only cleanup
//     6. password  the rules of sign-up (MIN_PASSWORD_LENGTH and MAX_PASSWORD_LENGTH). A weak password is a 400
//                  `validation_failed` here, BEFORE the claim, so the link is not consumed. Only someone who already holds a
//                  valid link ever sees this answer
//     7. claim     one conditional UPDATE (`used_at = now() where used_at is null and cancelled_at is null and not
//                  expired`): two simultaneous uses cannot both win, the second waits for the first to commit and then
//                  finds no row
//     8. audit     `reset_link.claimed`, in this same transaction. The actor is the membership's own user id, read from the
//                  database row, never from the request: this route has no session (the person cannot sign in), which is
//                  the one documented exception to "the actor comes from the session"
//   COMMIT. Nothing is undone after this point: no rollback, no "un-claim", no compensation.
//   Better Auth    `auth.api.resetPassword` (server side; the public endpoint stays disabled). It consumes its own single-use
//                  token, sets the password and deletes every session of the person in one transaction of its own
//                  (`revokeSessionsOnPasswordReset: true`).
//   Transaction 2  on success: `reset_link.used`. On a Better Auth error: `reset_link.failed` (reason `auth_error`), best
//                  effort; if that write fails too, the event `reset_link.failed_audit_failed` is logged with the request
//                  id only. The link STAYS spent and the answer is the generic failure; the Admin creates a new link.
//
// A claimed row without a `reset_link.used` row means the OUTCOME IS UNKNOWN: Better Auth may or may not have changed the
// password (for example the connection was lost after Better Auth committed, or the process stopped between the two
// steps). A `reset_link.failed` row says only that the call to Better Auth raised an error: it does NOT prove that the
// password is unchanged (Better Auth can commit and then the call can still throw, for example when the connection is
// lost), so it does not settle the outcome either. In every case the link cannot be used again; the person
// tries their old password or asks the Admin for a new link.
//
// Every refusal before the claim, and every failure after it, is the same answer: 400 `reset_link_invalid`, one message,
// nothing about why. The one exception is the weak password (400 `validation_failed`, before the claim).
import type { UseResetLinkBody } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { writeAudit } from "../audit/write.js";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../auth/create-auth.js";
import type { AppDeps } from "../deps.js";
import { ApiError } from "../errors.js";
import { belongsOnlyTo } from "./create.js";
import { hashesEqual, hashSecret, parseResetToken } from "./token.js";

/** The one answer for every way a link can be unusable. */
export const resetLinkInvalid = (): ApiError =>
  new ApiError("reset_link_invalid", "This reset link is not valid");

const NO_HASH = Buffer.alloc(32);
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

type LinkRow = {
  id: string;
  membership_id: string;
  token_hash: Buffer;
  expires_at: Date;
  used_at: Date | null;
  cancelled_at: Date | null;
  user_id: string;
};

interface Claim {
  userId: string;
  membershipId: string;
  usedAt: string;
}

/** Transaction 1: steps 2 to 8. Throws before the claim leave the link untouched (the transaction rolls back). */
async function validateAndClaim(
  tx: Tx,
  input: UseResetLinkBody,
  ids: { organizationId: string; linkId: string },
  hash: Buffer,
  now: Date,
): Promise<Claim> {
  const { organizationId, linkId } = ids;
  // 2. load
  const found = await tx.query<LinkRow>(
    `select l.id, l.membership_id, l.token_hash, l.expires_at, l.used_at, l.cancelled_at, m.user_id
       from ps_app.reset_links l
       join ps_app.memberships m on m.id = l.membership_id and m.organization_id = l.organization_id
      where l.id = $1::uuid`,
    [linkId],
  );
  const link = found.rows[0];
  // 3. compare (always, so an unknown link and a wrong secret cost the same)
  const same = hashesEqual(hash, link?.token_hash ?? NO_HASH);
  if (link === undefined || !same) throw resetLinkInvalid();
  // 4. state
  if (link.used_at !== null || link.cancelled_at !== null) throw resetLinkInvalid();
  if (new Date(link.expires_at).getTime() <= now.getTime()) throw resetLinkInvalid();
  // 5. recheck
  if (!(await belongsOnlyTo(tx, link.user_id, organizationId))) throw resetLinkInvalid();
  // 6. password
  if (
    input.newPassword.length < MIN_PASSWORD_LENGTH ||
    input.newPassword.length > MAX_PASSWORD_LENGTH
  ) {
    throw new ApiError("validation_failed", "The new password does not meet the password rules");
  }
  // 7. claim
  const claimed = await tx.query<{ used_at: string }>(
    `update ps_app.reset_links set used_at = now()
      where id = $1::uuid and token_hash = $2 and used_at is null and cancelled_at is null
        and expires_at > $3::timestamptz
      returning to_char(used_at at time zone 'UTC', ${ISO}) as used_at`,
    [linkId, hash, now.toISOString()],
  );
  const usedAt = claimed.rows[0]?.used_at;
  if (usedAt === undefined) throw resetLinkInvalid();
  // 8. audit (same transaction: if it fails the claim is rolled back and Better Auth is never called)
  await writeAudit(
    tx,
    { actorUserId: link.user_id, organizationId },
    {
      action: "reset_link.claimed",
      entityType: "reset_link",
      entityId: linkId,
      after: {
        reset_link_id: linkId,
        membership_id: link.membership_id,
        expires_at: new Date(link.expires_at).toISOString(),
      },
    },
  );
  return { userId: link.user_id, membershipId: link.membership_id, usedAt };
}

/** POST /v1/reset-links/use. Resolves when the password has been changed; throws ApiError otherwise. */
export async function useResetLink(
  deps: AppDeps,
  input: UseResetLinkBody,
  requestId: string,
): Promise<void> {
  const parsed = parseResetToken(input.token);
  if (parsed === null) throw resetLinkInvalid();
  const { organizationId, linkId, secret } = parsed;
  const now = deps.now();

  // Transaction 1: validate everything that must not burn the link, then claim it and commit.
  const claim = await deps.db.withOrg(organizationId, (tx) =>
    validateAndClaim(tx, input, { organizationId, linkId }, hashSecret(secret), now),
  );
  const actor = { actorUserId: claim.userId, organizationId };

  // Better Auth. From here on nothing makes the link usable again.
  let resetDone = false;
  try {
    await deps.auth.api.resetPassword({ body: { token: secret, newPassword: input.newPassword } });
    resetDone = true;
  } catch {
    // Better Auth refused (its own token expired or was consumed, or its database failed). The error is not logged: an
    // error object is not worth the risk of carrying the password. The link stays spent.
    deps.logger.warn("reset_link.auth_rejected", { requestId });
  }

  // Transaction 2: say how it ended. Failing to write this is logged by request id only; it never reopens the link.
  try {
    await deps.db.withOrg(organizationId, async (tx) => {
      if (resetDone) {
        await writeAudit(tx, actor, {
          action: "reset_link.used",
          entityType: "reset_link",
          entityId: linkId,
          after: {
            reset_link_id: linkId,
            membership_id: claim.membershipId,
            used_at: claim.usedAt,
          },
        });
      } else {
        await writeAudit(tx, actor, {
          action: "reset_link.failed",
          entityType: "reset_link",
          entityId: linkId,
          after: { reset_link_id: linkId, membership_id: claim.membershipId, reason: "auth_error" },
        });
      }
    });
  } catch {
    // A claimed row with no used or failed row: the outcome is unknown (see the top of this file).
    deps.logger.error(
      resetDone ? "reset_link.used_audit_failed" : "reset_link.failed_audit_failed",
      {
        requestId,
      },
    );
    // Better Auth DID reset the password but the row that says so is missing: the owner's rule is to answer with the
    // generic failure, so the person is told to ask for a new link or try their password.
    throw resetLinkInvalid();
  }
  if (!resetDone) throw resetLinkInvalid();
}
