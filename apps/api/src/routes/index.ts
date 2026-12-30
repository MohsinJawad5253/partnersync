// Every declared route of the API. Later tasks (P1-08 and on) add their route modules to this list; the route
// coverage test (routes/coverage.test.ts) then checks them against what Express really registered.
import type { RouteDefinition } from "./declare.js";
import { listAuditLog } from "./audit.js";
import {
  acceptInvitationRoute,
  createInvitationRoute,
  listInvitationsRoute,
  previewInvitationRoute,
  revokeInvitationRoute,
} from "./invitations.js";
import { changeMemberRoleRoute, listMembers, removeMemberRoute } from "./members.js";
import { getMe, getOrganization, listMyOrganizations } from "./me.js";
import { createResetLinkRoute, useResetLinkRoute } from "./reset-links.js";
import { health, openapi } from "./system.js";

export const appRoutes: readonly RouteDefinition[] = [
  health,
  openapi,
  getMe,
  listMyOrganizations,
  getOrganization,
  listMembers,
  changeMemberRoleRoute,
  removeMemberRoute,
  listAuditLog,
  createInvitationRoute,
  listInvitationsRoute,
  revokeInvitationRoute,
  previewInvitationRoute,
  acceptInvitationRoute,
  createResetLinkRoute,
  useResetLinkRoute,
];
