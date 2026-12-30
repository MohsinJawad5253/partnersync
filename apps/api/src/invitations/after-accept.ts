// What happens after someone has joined an organisation through an invitation (P1-09, ADR 0025 "Reset links").
//
// A reset link may only be used by a person who belongs to exactly ONE organisation. When a person joins another
// organisation, their open reset links in their OTHER organisations are cancelled here (audit `reset_link.cancelled`,
// reason `joined_another_org`, actor = the person who joined), one transaction per organisation. This is CLEANUP: the
// recheck when a link is used (reset-links/use.ts, step 5) is the guarantee, and it refuses a link of a person who is in
// several organisations whether or not this cleanup ran.
//
// The function is called after the acceptance has been committed (accept_invitation is one database statement), so the
// membership exists already and the invitation is consumed. A failure here must NOT turn the acceptance into an error for
// the caller: it is logged as an event with the request id and nothing else (no user id, no organisation id, no error
// object), and the accept carries on.
import type { AppDeps } from "../deps.js";
import { cancelOpenLinksOfUser } from "../reset-links/cancel.js";

export interface JoinedOrganization {
  readonly userId: string;
  /** The organisation they joined: their links in THIS organisation are not touched. */
  readonly organizationId: string;
  /** For the log line only. */
  readonly requestId: string;
}

export type AfterAcceptHook = (deps: AppDeps, joined: JoinedOrganization) => Promise<void>;

/** Cancel the open reset links of `joined.userId` in every organisation except `joined.organizationId`. */
export const cancelOpenResetLinksElsewhere: AfterAcceptHook = async (deps, joined) => {
  const { userId, organizationId, requestId } = joined;
  try {
    const { rows } = await deps.db.query<{ organization_id: string }>(
      "select organization_id from ps_identity.list_my_memberships($1)",
      [userId],
    );
    for (const other of rows) {
      if (other.organization_id === organizationId) continue;
      try {
        await deps.db.withOrg(other.organization_id, (tx) =>
          cancelOpenLinksOfUser(
            tx,
            { actorUserId: userId, organizationId: other.organization_id },
            userId,
            "joined_another_org",
            deps.now(),
          ),
        );
      } catch {
        // One organisation failing does not stop the next one.
        deps.logger.error("reset_link.cleanup_failed", { requestId });
      }
    }
  } catch {
    deps.logger.error("reset_link.cleanup_failed", { requestId });
  }
};

/** Run in this order after a successful `accepted`. */
export const AFTER_ACCEPT_HOOKS: readonly AfterAcceptHook[] = [cancelOpenResetLinksElsewhere];
