// The request pipeline for declared routes (ADR 0025, steps 1 to 5), minus running the handler (routes/declare.ts).
//
//   1. session      resolved by the injected SessionResolver (P1-06 supplies Better Auth); none: 401
//   2. CSRF         a cookie-authenticated request that changes data must carry a trusted Origin; otherwise 403
//   3. header       X-Organization-Id, a UUID, nothing else is looked at; missing or malformed: 400
//   4. membership   get_membership on EVERY request, no cache; no row: 404 (same answer as an unknown organisation)
//   5. permission   can(role, action); a member without it: 403
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import type { Db } from "@partnersync/db";
import { can, isRole, type Action, type Role } from "@partnersync/domain";
import type { IncomingHttpHeaders } from "node:http";
import { ApiError, notFound } from "./errors.js";

export type SessionVia = "cookie" | "bearer";

export interface ResolvedSession {
  userId: string;
  /** How the caller authenticated. Only cookie sessions need CSRF protection. */
  via: SessionVia;
  /**
   * The caller's own profile as the session library knows it (P1-07, for GET /v1/me). The app role cannot read the
   * auth tables, so this is the only place the caller's name and email come from. Absent in tests that fake a session.
   */
  user?: { name: string; email: string };
  /**
   * `Set-Cookie` lines the session library wants sent with the response (a sliding session gets a new cookie
   * lifetime). The route pipeline appends them to the response. Only for cookie sessions (P1-06).
   */
  setCookies?: readonly string[];
}

/** Returns the session for these headers, or null when there is none (no cookie, no token, expired, revoked). */
export type SessionResolver = (request: {
  headers: IncomingHttpHeaders;
}) => Promise<ResolvedSession | null>;

export interface Membership {
  membershipId: string;
  role: Role;
}

/** Looks the membership up in the database every time it is called. It must not cache. */
export type MembershipResolver = (
  userId: string,
  organizationId: string,
) => Promise<Membership | null>;

/** The caller, as established by steps 1 to 4. Handlers get this and nothing from the body (ADR 0025). */
export interface OrgContext {
  readonly actorUserId: string;
  readonly organizationId: string;
  readonly membershipId: string;
  readonly role: Role;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The default resolver: ps_identity.get_membership (ADR 0024), a SECURITY DEFINER function the app role may execute. */
export function createDbMembershipResolver(db: Pick<Db, "query">): MembershipResolver {
  return async (userId, organizationId) => {
    const { rows } = await db.query<{ membership_id: string; role: string }>(
      "select membership_id, role from ps_identity.get_membership($1, $2)",
      [userId, organizationId],
    );
    const row = rows[0];
    if (row === undefined) return null;
    // A role the code does not know is a broken database, not a reason to guess: fail closed (500).
    if (!isRole(row.role)) throw new Error("get_membership returned an unknown role");
    return { membershipId: row.membership_id, role: row.role };
  };
}

export function parseOrganizationHeader(value: string | undefined): string {
  if (value === undefined || value.trim() === "") {
    throw new ApiError(
      "invalid_organization_header",
      `The ${ORGANIZATION_HEADER} header is required`,
    );
  }
  const id = value.trim();
  if (!UUID.test(id)) {
    throw new ApiError(
      "invalid_organization_header",
      `The ${ORGANIZATION_HEADER} header must be a UUID`,
    );
  }
  return id.toLowerCase();
}

export const CHANGING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF check for a request that changes data and is authenticated by a cookie. `Origin` must equal one of the trusted
 * origins exactly. A missing Origin is refused too (browsers send it on cross-site POST, PUT, PATCH and DELETE).
 */
export function assertTrustedOrigin(
  origin: string | undefined,
  trustedOrigins: readonly string[],
): void {
  if (origin === undefined || !trustedOrigins.includes(origin)) {
    throw new ApiError("origin_not_allowed", "This origin is not allowed to make this request");
  }
}

/**
 * Decides whether the CSRF check applies. A cookie session: yes. A bearer session: no (a browser never attaches it
 * by itself). A public route: only when the request carries a Cookie header, because then a browser may be acting
 * with credentials we do not know about; a request without cookies (a script, the mobile app) has nothing to forge.
 */
export function needsOriginCheck(
  method: string,
  session: ResolvedSession | null,
  headers: IncomingHttpHeaders,
): boolean {
  if (!CHANGING_METHODS.has(method)) return false;
  if (session !== null) return session.via === "cookie";
  return headers.cookie !== undefined && headers.cookie !== "";
}

/** Steps 3 to 5 for an organisation route. Throws ApiError; returns the context on success. */
export async function authorizeOrg(
  userId: string,
  headerValue: string | undefined,
  action: Action,
  resolveMembership: MembershipResolver,
): Promise<OrgContext> {
  const organizationId = parseOrganizationHeader(headerValue);
  const membership = await resolveMembership(userId, organizationId);
  if (membership === null) throw notFound();
  if (!can(membership.role, action)) {
    throw new ApiError("forbidden", "You do not have permission to do this");
  }
  return {
    actorUserId: userId,
    organizationId,
    membershipId: membership.membershipId,
    role: membership.role,
  };
}
