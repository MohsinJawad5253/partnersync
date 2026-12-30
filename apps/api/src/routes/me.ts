// The caller's own data (P1-07): who am I, which organisations am I in, and the organisation named by the header.
// The organisation of a request comes from the header only; there is no "switch" route (switching is a client action).
import {
  meResponseSchema,
  organizationResponseSchema,
  organizationsResponseSchema,
} from "@partnersync/contracts";
import { isRole } from "@partnersync/domain";
import { notFound } from "../errors.js";
import { defineRoute } from "./declare.js";

export const getMe = defineRoute({
  method: "get",
  path: "/v1/me",
  summary: "The signed-in person: id, name and email. Needs no organisation.",
  auth: "session",
  response: meResponseSchema,
  handler: (ctx) => {
    const user = ctx.session.user;
    // Only a session resolver that does not know the profile (a test double) gets here: fail instead of guessing.
    if (user === undefined) throw new Error("the session has no profile");
    return { id: ctx.session.userId, name: user.name, email: user.email };
  },
});

export const listMyOrganizations = defineRoute({
  method: "get",
  path: "/v1/organizations",
  summary:
    "The organisations the signed-in person belongs to, with their role in each. Needs no header.",
  auth: "session",
  response: organizationsResponseSchema,
  handler: async (ctx) => {
    const { rows } = await ctx.deps.db.query<{
      organization_id: string;
      organization_name: string;
      role: string;
    }>("select organization_id, organization_name, role from ps_identity.list_my_memberships($1)", [
      ctx.session.userId,
    ]);
    return {
      organizations: rows.map((r) => {
        if (!isRole(r.role)) throw new Error("list_my_memberships returned an unknown role");
        return { id: r.organization_id, name: r.organization_name, role: r.role };
      }),
    };
  },
});

export const getOrganization = defineRoute({
  method: "get",
  path: "/v1/organization",
  summary: "The organisation named by the X-Organization-Id header, and the caller's role in it.",
  auth: "org",
  permission: "org.view",
  response: organizationResponseSchema,
  handler: (ctx) =>
    ctx.withOrg(async (tx) => {
      const { rows } = await tx.query<{ id: string; name: string }>(
        "select id, name from ps_app.organizations",
      );
      const row = rows[0];
      if (row === undefined) throw notFound();
      return { organization: { id: row.id, name: row.name }, role: ctx.org.role };
    }),
});
