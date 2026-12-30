// Members of the organisation (P1-07): list, change a role, remove. All three are Admin only (permission matrix).
//
// The target of PATCH and DELETE is the Better Auth user id in the path (the list returns user ids, not membership
// ids). It is looked up under row-level security inside the organisation of the header, so a user of another
// organisation and an unknown user are the same 404. The rules (last-Admin guard, invitation revocation, audit) are in
// members/manage.ts.
import {
  changeRoleBodySchema,
  changeRoleResponseSchema,
  membersResponseSchema,
  userIdParamSchema,
} from "@partnersync/contracts";
import { isRole } from "@partnersync/domain";
import { changeMemberRole, removeMember } from "../members/manage.js";
import { defineRoute } from "./declare.js";

const asIso = (value: Date | string): string => new Date(value).toISOString();

export const listMembers = defineRoute({
  method: "get",
  path: "/v1/members",
  summary: "Every member of the organisation with name, email, role and join time. Admin only.",
  auth: "org",
  // ps_identity.list_org_members only checks that the caller is a member; this permission is what keeps the
  // Program Manager, Finance and Viewer roles out.
  permission: "member.list",
  response: membersResponseSchema,
  handler: async (ctx) => {
    const { rows } = await ctx.deps.db.query<{
      user_id: string;
      name: string;
      email: string;
      role: string;
      joined_at: Date | string;
    }>("select user_id, name, email, role, joined_at from ps_identity.list_org_members($1, $2)", [
      ctx.org.actorUserId,
      ctx.org.organizationId,
    ]);
    return {
      members: rows.map((r) => {
        if (!isRole(r.role)) throw new Error("list_org_members returned an unknown role");
        return {
          userId: r.user_id,
          name: r.name,
          email: r.email,
          role: r.role,
          joinedAt: asIso(r.joined_at),
        };
      }),
    };
  },
});

export const changeMemberRoleRoute = defineRoute({
  method: "patch",
  path: "/v1/members/:userId",
  summary:
    "Change a member's role. Refused (409 last_admin) when no Admin would remain. Demoting an Admin revokes the invitations they created. Admin only.",
  auth: "org",
  permission: "member.change_role",
  params: userIdParamSchema,
  body: changeRoleBodySchema,
  response: changeRoleResponseSchema,
  handler: (ctx) =>
    ctx.withOrg((tx) =>
      changeMemberRole(tx, ctx.org, ctx.params.userId, ctx.body.role, ctx.deps.now()),
    ),
});

export const removeMemberRoute = defineRoute({
  method: "delete",
  path: "/v1/members/:userId",
  summary:
    "Remove a member (also oneself, if another Admin remains; 409 last_admin otherwise). Removing an Admin revokes the invitations they created. Admin only.",
  auth: "org",
  permission: "member.remove",
  params: userIdParamSchema,
  handler: async (ctx) => {
    await ctx.withOrg((tx) => removeMember(tx, ctx.org, ctx.params.userId, ctx.deps.now()));
  },
});
