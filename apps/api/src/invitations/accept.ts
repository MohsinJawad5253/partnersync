// Previewing and accepting an invitation (P1-08, ADR 0024, ADR 0025).
//
// Both start from the token in a request BODY: it is hashed here (SHA-256) and only the hash goes to the database. The
// functions of ps_identity do the real work, as one statement each:
//   preview_invitation(hash)        one row while the invitation is valid, else none
//   accept_invitation(hash, user)   one row: status, organization_id, role; it locks the invitation row, so two
//                                   simultaneous accepts run one after the other, and it writes the audit rows
//                                   (`invitation.accepted`, `member.added`) itself: this file never writes them again.
//
// Status map of accept (the function's check order is: not_found, already_accepted, email_mismatch, used, revoked,
// expired, already_member, accepted):
//   accepted           200 { organizationId, role }
//   already_accepted   the same person retrying. It NEVER grants access by itself: the person may have been removed
//                      from the organisation after accepting. get_membership decides: no membership now is the same 404
//                      as an unknown token, a membership is 200 with the CURRENT role (not the invited one).
//   already_member     409 already_member (with organizationId and role: they are a member, so nothing is leaked)
//   not_found          404 not_found     (unknown token, and also an unknown user id, which a valid session cannot have)
//   expired            410 invitation_expired
//   revoked            410 invitation_revoked
//   used               409 invitation_used
//   email_mismatch     403 invitation_email_mismatch
// Known limit (documented in the README): emails are not verified, having the link is the proof; the sign-up gate
// compares masked emails and accept_invitation compares the full email.
import type { AcceptInvitationResponse, InvitationPreviewResponse } from "@partnersync/contracts";
import { isRole, type Role } from "@partnersync/domain";
import type { AppDeps } from "../deps.js";
import { ApiError, notFound } from "../errors.js";
import { AFTER_ACCEPT_HOOKS } from "./after-accept.js";
import { hashInvitationToken } from "./token.js";

const asRole = (value: string | null): Role => {
  if (value === null || !isRole(value))
    throw new Error("accept_invitation returned an unknown role");
  return value;
};

/** POST /v1/invitations/preview. One answer (404) for an unknown, expired, revoked and used token. */
export async function previewInvitation(
  deps: AppDeps,
  token: string,
): Promise<InvitationPreviewResponse> {
  const { rows } = await deps.db.query<{
    organization_name: string;
    role: string;
    masked_email: string;
    expires_at: Date | string;
  }>(
    "select organization_name, role, masked_email, expires_at from ps_identity.preview_invitation($1)",
    [hashInvitationToken(token)],
  );
  const row = rows[0];
  if (row === undefined) throw notFound();
  return {
    organizationName: row.organization_name,
    role: asRole(row.role),
    maskedEmail: row.masked_email,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/** POST /v1/invitations/accept. `userId` comes from the session, never from the body. */
export async function acceptInvitation(
  deps: AppDeps,
  userId: string,
  token: string,
  requestId = "unknown",
): Promise<AcceptInvitationResponse> {
  const { rows } = await deps.db.query<{
    status: string;
    organization_id: string | null;
    role: string | null;
  }>("select status, organization_id, role from ps_identity.accept_invitation($1, $2)", [
    hashInvitationToken(token),
    userId,
  ]);
  const row = rows[0];
  if (row === undefined) throw new Error("accept_invitation returned no row");

  switch (row.status) {
    case "accepted": {
      const organizationId = row.organization_id;
      if (organizationId === null) throw new Error("accept_invitation returned no organisation");
      // The acceptance is committed. The cleanup never fails the accept (see after-accept.ts); the catch is a second
      // barrier for a hook that was written without one.
      for (const hook of AFTER_ACCEPT_HOOKS) {
        try {
          await hook(deps, { userId, organizationId, requestId });
        } catch {
          deps.logger.error("after_accept_hook_failed", { requestId });
        }
      }
      return { organizationId, role: asRole(row.role) };
    }
    case "already_accepted": {
      const organizationId = row.organization_id;
      if (organizationId === null) throw new Error("accept_invitation returned no organisation");
      // The link was used by this person before. Access depends on the membership they have NOW, read from the
      // database on this request. A person who was removed since gets the answer an unknown token gets.
      const membership = await deps.membershipResolver(userId, organizationId);
      if (membership === null) throw notFound();
      return { organizationId, role: membership.role };
    }
    case "already_member": {
      const organizationId = row.organization_id;
      if (organizationId === null) throw new Error("accept_invitation returned no organisation");
      throw new ApiError(
        "already_member",
        "You already belong to this organisation",
        {},
        { organizationId, role: asRole(row.role) },
      );
    }
    case "not_found":
      throw notFound();
    case "expired":
      throw new ApiError("invitation_expired", "This invitation has expired");
    case "revoked":
      throw new ApiError("invitation_revoked", "This invitation was revoked");
    case "used":
      throw new ApiError("invitation_used", "This invitation was already used");
    case "email_mismatch":
      throw new ApiError(
        "invitation_email_mismatch",
        "This invitation was sent to a different email address",
      );
    default:
      // A status the code does not know is a broken database function, not a reason to guess: fail closed (500).
      throw new Error("accept_invitation returned an unknown status");
  }
}
