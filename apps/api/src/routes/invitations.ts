// Invitations (P1-08): an Admin creates, lists and revokes them; anyone with a link can preview it; a signed-in person
// accepts it. The rules (token, hashing, expiry, audit, status mapping) are in invitations/.
//
// The token is only ever in a request or response BODY, never in a URL, so it cannot reach an access log, a browser
// history or a Referer header. Every response of this API carries `Cache-Control: no-store` and
// `Referrer-Policy: no-referrer` (middleware.ts `responseHeaders`), which covers the responses that hold a token
// (create, preview, accept) and their errors; the tests check those three routes explicitly.
import {
  acceptInvitationResponseSchema,
  createInvitationBodySchema,
  createInvitationResponseSchema,
  invitationIdParamSchema,
  invitationListQuerySchema,
  invitationListResponseSchema,
  invitationPreviewResponseSchema,
  invitationTokenBodySchema,
  revokeInvitationResponseSchema,
} from "@partnersync/contracts";
import { acceptInvitation, previewInvitation } from "../invitations/accept.js";
import { createInvitation, listInvitations, revokeInvitation } from "../invitations/manage.js";
import { defineRoute } from "./declare.js";

export const createInvitationRoute = defineRoute({
  method: "post",
  path: "/v1/invitations",
  summary:
    "Invite a person by email with a role. Returns the link token ONCE; only its hash is stored. Admin only.",
  auth: "org",
  permission: "member.invite",
  body: createInvitationBodySchema,
  response: createInvitationResponseSchema,
  status: 201,
  handler: (ctx) => ctx.withOrg((tx) => createInvitation(tx, ctx.org, ctx.body, ctx.deps.now())),
});

export const listInvitationsRoute = defineRoute({
  method: "get",
  path: "/v1/invitations",
  summary:
    "The organisation's invitations, newest first, with status (pending, accepted, revoked, expired). Never the token. Admin only.",
  auth: "org",
  permission: "invitation.list",
  query: invitationListQuerySchema,
  response: invitationListResponseSchema,
  handler: (ctx) =>
    ctx.withOrg((tx) =>
      listInvitations(
        tx,
        ctx.org.organizationId,
        { limit: ctx.query.limit, cursor: ctx.query.cursor },
        ctx.deps.now(),
      ),
    ),
});

export const revokeInvitationRoute = defineRoute({
  method: "post",
  path: "/v1/invitations/:invitationId/revoke",
  summary:
    "Revoke an invitation that is not accepted or revoked yet (409 invitation_not_pending otherwise). Admin only.",
  auth: "org",
  permission: "invitation.revoke",
  params: invitationIdParamSchema,
  response: revokeInvitationResponseSchema,
  errors: ["invitation_not_pending"],
  handler: (ctx) => ctx.withOrg((tx) => revokeInvitation(tx, ctx.org, ctx.params.invitationId)),
});

export const previewInvitationRoute = defineRoute({
  method: "post",
  path: "/v1/invitations/preview",
  summary:
    "What an invitation link is for: organisation name, role, masked email and expiry. One 404 for an unknown, expired, revoked or used token. Public, rate limited.",
  auth: "public",
  rateLimit: "invitationPreview",
  body: invitationTokenBodySchema,
  response: invitationPreviewResponseSchema,
  errors: ["not_found"],
  handler: (ctx) => previewInvitation(ctx.deps, ctx.body.token),
});

export const acceptInvitationRoute = defineRoute({
  method: "post",
  path: "/v1/invitations/accept",
  summary:
    "Join the organisation the invitation is for. The signed-in person's email must match the invited one. Rate limited.",
  auth: "session",
  rateLimit: "invitationAccept",
  body: invitationTokenBodySchema,
  response: acceptInvitationResponseSchema,
  errors: [
    "not_found",
    "invitation_email_mismatch",
    "invitation_used",
    "already_member",
    "invitation_expired",
    "invitation_revoked",
  ],
  handler: (ctx) => acceptInvitation(ctx.deps, ctx.session.userId, ctx.body.token, ctx.requestId),
});
