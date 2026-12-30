// What to SHOW a person (P1-12 part 2). A courtesy only: the API decides every request, and every action still handles a
// 401, 403 and 404 from it. `can()` comes from @partnersync/domain, the same table the API uses (docs/permission-matrix.md);
// this file adds no rule of its own, it only maps each page and each button to the action the API checks for it.
import { can, type Action } from "@partnersync/domain";

export interface AppPage {
  readonly id: "overview" | "members" | "invitations" | "audit-log";
  readonly href: string;
  readonly label: string;
  /** The action the API checks on the page's main call. */
  readonly action: Action;
}

export const APP_PAGES: readonly AppPage[] = Object.freeze([
  { id: "overview", href: "/overview", label: "Overview", action: "org.view" },
  { id: "members", href: "/members", label: "Members", action: "member.list" },
  { id: "invitations", href: "/invitations", label: "Invitations", action: "invitation.list" },
  { id: "audit-log", href: "/audit-log", label: "Audit log", action: "audit_log.read" },
]);

/** The routes that need a selected organisation. `/orgs` does not. */
export const ORG_PATHS: readonly string[] = APP_PAGES.map((page) => page.href);

/** Pages to list in the navigation for a role. An unknown role (not loaded yet) sees the overview only. */
export function visiblePages(role: unknown): readonly AppPage[] {
  return APP_PAGES.filter((page) => page.id === "overview" || can(role, page.action));
}

/** The buttons of the pages. Each one is the action the API checks for the call behind the button. */
export const canChangeRole = (role: unknown): boolean => can(role, "member.change_role");
export const canRemoveMember = (role: unknown): boolean => can(role, "member.remove");
export const canCreateResetLink = (role: unknown): boolean => can(role, "reset_link.create");
export const canInvite = (role: unknown): boolean => can(role, "member.invite");
export const canRevokeInvitation = (role: unknown): boolean => can(role, "invitation.revoke");
