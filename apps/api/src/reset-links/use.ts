// Using an Admin reset link (P1-09, ADR 0004 condition 3, ADR 0025 "Reset links"). Public route: the secret in the token
// is the credential, so the organisation comes from the token (not from a header) and everything is looked up inside
// `withOrg(<that organisation>)`: row-level security shows only that organisation's rows.
//
// One transaction does it all, and the order is the point:
//   1. parse     the token must be exactly `<org uuid>.<link uuid>.<secret>`
//   2. load      the link by id (and the membership it belongs to), in the token's organisation
//   3. compare   SHA-256(secret) with `token_hash`, in constant time (a dummy hash when there is no row)
//   4. state     not used, not cancelled, not expired by the application clock (`deps.now()`, the same clock that set
//                `expires_at`; `used_at` and `cancelled_at` themselves are the database's `now()`)
//   5. recheck   the person must belong to exactly one organisation, THIS one, right now (`list_my_memberships`). This is
//                the guarantee of the single-organisation rule; cancelling links when someone joins another organisation
//                (invitations/after-accept.ts) is only cleanup
//   6. password  the rules of sign-up (the Better Auth settings MIN_PASSWORD_LENGTH and MAX_PASSWORD_LENGTH). A weak
//                password is a 400 `validation_failed` here, BEFORE the claim, so the link is not consumed. This is the only
//                answer that differs from the generic failure, and only someone who already holds a valid link ever sees it
//   7. claim     one conditional UPDATE (`used_at = now() where used_at is null and cancelled_at is null and not expired`):
//                two simultaneous uses cannot both win, the second waits for the first and then finds no row
//   8. audit     `reset_link.used`, in this same transaction. The actor is the membership's own user id, read from the
//                database row, never from the request: this route has no session (the person cannot sign in), which is the
//                one documented exception to "the actor comes from the session"
//   9. reset     `auth.api.resetPassword` (server side; the public endpoint stays disabled). Better Auth consumes its own
//                single-use token, sets the password and deletes every session of the person in one transaction of its own
//                (`revokeSessionsOnPasswordReset: true`). If it refuses, our transaction is rolled back, so the claim and the
//                audit row disappear and the link is NOT consumed by a failed reset (the brief's "compensate by setting
//                used_at back" is this rollback, with no window in which a crash leaves a consumed link behind)
// Every failure from 1 to 5, 7 and 9 is the same answer: 400 `reset_link_invalid`, one message, nothing about why.
// Known limit: Better Auth commits the new password BEFORE our transaction commits. If the database connection is lost in
// that instant, the password is changed, the link row stays unused and there is no `reset_link.used` row; the link cannot
// be used again (Better Auth's token is gone), so the result is a changed password and a missing audit row, nothing more.
import type { UseResetLinkBody } from "@partnersync/contracts";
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

/** POST /v1/reset-links/use. Resolves when the password has been changed; throws ApiError otherwise. */
export async function useResetLink(
  deps: AppDeps,
  input: UseResetLinkBody,
  requestId: string,
): Promise<void> {
  const parsed = parseResetToken(input.token);
  if (parsed === null) throw resetLinkInvalid();
  const { organizationId, linkId, secret } = parsed;
  const hash = hashSecret(secret);
  const now = deps.now();

  await deps.db.withOrg(organizationId, async (tx) => {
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
    // 8. audit (same transaction)
    await writeAudit(
      tx,
      { actorUserId: link.user_id, organizationId },
      {
        action: "reset_link.used",
        entityType: "reset_link",
        entityId: linkId,
        after: { reset_link_id: linkId, membership_id: link.membership_id, used_at: usedAt },
      },
    );
    // 9. reset
    try {
      await deps.auth.api.resetPassword({
        body: { token: secret, newPassword: input.newPassword },
      });
    } catch {
      // Better Auth refused (its own token expired or was consumed). The error is not logged: it can only say "invalid
      // token", and an error object is not worth the risk of carrying the password. Rolling back un-claims the link.
      deps.logger.warn("reset_link.auth_rejected", { requestId });
      throw resetLinkInvalid();
    }
  });
}
