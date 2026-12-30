// SEAM FOR P1-09: what must happen after someone has joined an organisation through an invitation.
//
// ADR 0025 ("Admin reset links"): a reset link may only be used by a person who belongs to exactly ONE organisation.
// When a person joins another organisation, their open reset links in their OTHER organisations must be cancelled
// (audit `reset_link.cancelled`, reason `joined_another_org`). The recheck when a link is used is the guarantee (the
// person is then in two organisations and the link is refused); the cancellation here is cleanup so that an old link
// does not stay open for nothing.
//
// P1-08 only provides the place. `cancelOpenResetLinksElsewhere` does nothing yet. P1-09 replaces its body. The
// function is called after the acceptance has been committed (accept_invitation is one database statement), with:
//   - userId           the person who joined
//   - organizationId   the organisation they joined (their links in THIS organisation are not touched)
// It must be safe to fail: the membership exists already, so a failure here must not turn the acceptance into an error
// for the caller; P1-09 decides whether to log the failure and rely on the recheck at use time.
import type { AppDeps } from "../deps.js";

export interface JoinedOrganization {
  readonly userId: string;
  readonly organizationId: string;
}

export type AfterAcceptHook = (deps: AppDeps, joined: JoinedOrganization) => Promise<void>;

/** P1-09: cancel the open reset links of `joined.userId` in every organisation except `joined.organizationId`. */
export const cancelOpenResetLinksElsewhere: AfterAcceptHook = async () => {
  // Intentionally empty until P1-09.
};

/** Run in this order after a successful `accepted`. */
export const AFTER_ACCEPT_HOOKS: readonly AfterAcceptHook[] = [cancelOpenResetLinksElsewhere];
