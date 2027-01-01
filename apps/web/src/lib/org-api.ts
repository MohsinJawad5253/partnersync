// The API calls that belong to ONE organisation, bound to that organisation and to the AbortSignal of one request
// (P1-12 part 2). A page never passes an organisation id: the store builds this object from the organisation that is
// selected at the moment the request starts, so `X-Organization-Id` can only be the current one (api.ts sets the header
// from the `orgId` it is given and nowhere else).
import type { CreateInvitationBody, RoleName } from "@partnersync/contracts";
import type { ApiClient } from "./api";

export function bindOrgApi(client: ApiClient, ctx: { signal: AbortSignal; orgId: string }) {
  const options = { signal: ctx.signal, orgId: ctx.orgId };
  return {
    organization: () => client.getOrganization(options),
    listMembers: () => client.listMembers(options),
    changeRole: (userId: string, role: RoleName) => client.changeRole(userId, role, options),
    removeMember: (userId: string) => client.removeMember(userId, options),
    createResetLink: (userId: string) => client.createResetLink(userId, options),
    createInvitation: (body: CreateInvitationBody) => client.createInvitation(body, options),
    listInvitations: (query: { limit?: number; cursor?: string } = {}) =>
      client.listInvitations(options, query),
    revokeInvitation: (invitationId: string) => client.revokeInvitation(invitationId, options),
    listAuditLog: (
      query: { limit?: number; cursor?: string; action?: string; entityType?: string } = {},
    ) => client.listAuditLog(options, query),
  } as const;
}

export type OrgApi = ReturnType<typeof bindOrgApi>;
