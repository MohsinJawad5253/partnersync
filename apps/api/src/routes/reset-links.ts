// Admin reset links (P1-09). No email: an Admin creates a link for a member who belongs to no other organisation and
// hands it over by some channel of their own; the person uses it to set a new password. The rules are in reset-links/.
//
// The token is only ever in a response BODY (create) or a request BODY (use), never in a URL, so it cannot reach an access
// log, a browser history or a Referer header. Every response of this API carries `Cache-Control: no-store` and
// `Referrer-Policy: no-referrer` (middleware.ts `responseHeaders`), error responses included; the tests check both routes.
import {
  createResetLinkResponseSchema,
  useResetLinkBodySchema,
  userIdParamSchema,
} from "@partnersync/contracts";
import { createResetLink } from "../reset-links/create.js";
import { useResetLink } from "../reset-links/use.js";
import { defineRoute } from "./declare.js";

export const createResetLinkRoute = defineRoute({
  method: "post",
  path: "/v1/members/:userId/reset-links",
  summary:
    "Create a password reset link for a member who belongs to no other organisation. Returns the link token ONCE; only its hash is stored. One refusal (409 reset_not_allowed) for every reason, including picking yourself. Admin only.",
  auth: "org",
  permission: "reset_link.create",
  rateLimit: "resetLinkCreate",
  params: userIdParamSchema,
  response: createResetLinkResponseSchema,
  status: 201,
  errors: ["reset_not_allowed"],
  handler: (ctx) => createResetLink(ctx.deps, ctx.org, ctx.params.userId),
});

export const useResetLinkRoute = defineRoute({
  method: "post",
  path: "/v1/reset-links/use",
  summary:
    "Set a new password with a reset link. Public (the secret in the token is the credential), rate limited. Every way a link can be unusable is the same 400 reset_link_invalid; a password that breaks the rules is a 400 validation_failed that does not consume the link. No content on success.",
  auth: "public",
  rateLimit: "resetLinkUse",
  body: useResetLinkBodySchema,
  errors: ["reset_link_invalid", "validation_failed"],
  handler: async (ctx) => {
    await useResetLink(ctx.deps, ctx.body, ctx.requestId);
  },
});
