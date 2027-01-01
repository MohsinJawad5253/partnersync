// What the in-memory store holds (P1-12 part 2). Types only.
//
// Organisation data (wiped when the organisation changes, in this tab and in every other tab):
import type {
  AuditEntry,
  Invitation,
  MeResponse,
  MembersResponse,
  OrganizationResponse,
  OrganizationsResponse,
} from "@partnersync/contracts";

/** A link the person has just created. Held in memory only, shown once, never written anywhere. */
export interface ShownLink {
  readonly kind: "invitation" | "reset";
  /** `<origin>/invite#<token>` or `<origin>/reset#<token>`. The token is in the fragment, never in a query. */
  readonly link: string;
  /** UTC ISO 8601, from the API. */
  readonly expiresAt: string;
  /** Who it is for, in words (a member's name, or the invited role), for the panel's heading. */
  readonly subject: string;
}

export interface OrgDataMap {
  /** GET /v1/organization: the name and the caller's role in it. */
  organization: OrganizationResponse;
  /** GET /v1/members. */
  members: MembersResponse["members"];
  /** GET /v1/invitations, pages appended. */
  invitations: { items: Invitation[]; nextCursor: string | null };
  /** GET /v1/audit-log, pages appended. `query` says which filters the items were loaded with. */
  audit: {
    items: AuditEntry[];
    nextCursor: string | null;
    query: { action: string | null; entityType: string | null };
  };
  /** The link just created, if any. */
  link: ShownLink;
}
export type OrgDataKey = keyof OrgDataMap;

// Data of the signed-in person (kept when the organisation changes, wiped when the session ends):
export interface UserDataMap {
  /** GET /v1/organizations. */
  organizations: OrganizationsResponse["organizations"];
  /** GET /v1/me. */
  me: MeResponse;
}
export type UserDataKey = keyof UserDataMap;
