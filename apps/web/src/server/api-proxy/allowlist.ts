// The allowlist of the same-origin API proxy (P1-12): the (method, path pattern) pairs the web app uses, and nothing
// else. It mirrors routes the API declares (apps/api/src/routes/*.ts and auth/endpoints.ts). Not forwarded on purpose:
// `/v1/health`, `/v1/openapi.json`, every other Better Auth endpoint (reset, sessions list, change-email, ...) and
// `GET /v1/auth/reset-password/:token`.
//
// The browser asks for `/api/v1/<rest>`; the proxy sees `/v1/<rest>` and only forwards a path that matches a pattern
// exactly. Parameters have strict shapes, so a slash, a dot, an encoded character or a space cannot get through, and the
// upstream path is built from the matched pattern, never from free text.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

const USER_ID = /^[A-Za-z0-9_-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Allowed query keys of a route, each with the shape of its value. A key not listed here is refused. */
type QueryRules = Readonly<Record<string, RegExp>>;

const LIST_QUERY: QueryRules = {
  limit: /^\d{1,3}$/,
  cursor: /^[A-Za-z0-9_-]{1,200}$/,
};

export interface ProxyRoute {
  readonly method: Method;
  /** The API path with `:name` for parameters, as the API declares it. */
  readonly pattern: string;
  readonly params?: Readonly<Record<string, RegExp>>;
  readonly query?: QueryRules;
  /** The request may carry `x-invitation-token` (sign-up only). */
  readonly invitationHeader?: true;
}

export const PROXY_ROUTES: readonly ProxyRoute[] = Object.freeze([
  // Better Auth, only the five endpoints the API exposes (auth/endpoints.ts).
  { method: "POST", pattern: "/v1/auth/sign-up/email", invitationHeader: true },
  { method: "POST", pattern: "/v1/auth/sign-in/email" },
  { method: "POST", pattern: "/v1/auth/sign-out" },
  { method: "GET", pattern: "/v1/auth/get-session" },
  { method: "POST", pattern: "/v1/auth/change-password" },
  // Identity (P1-07).
  { method: "GET", pattern: "/v1/me" },
  { method: "GET", pattern: "/v1/organizations" },
  { method: "GET", pattern: "/v1/organization" },
  { method: "GET", pattern: "/v1/members" },
  { method: "PATCH", pattern: "/v1/members/:userId", params: { userId: USER_ID } },
  { method: "DELETE", pattern: "/v1/members/:userId", params: { userId: USER_ID } },
  // Invitations (P1-08).
  { method: "POST", pattern: "/v1/invitations" },
  { method: "GET", pattern: "/v1/invitations", query: LIST_QUERY },
  {
    method: "POST",
    pattern: "/v1/invitations/:invitationId/revoke",
    params: { invitationId: UUID },
  },
  { method: "POST", pattern: "/v1/invitations/preview" },
  { method: "POST", pattern: "/v1/invitations/accept" },
  // Reset links (P1-09).
  {
    method: "POST",
    pattern: "/v1/members/:userId/reset-links",
    params: { userId: USER_ID },
  },
  { method: "POST", pattern: "/v1/reset-links/use" },
  // Audit log (P1-10).
  {
    method: "GET",
    pattern: "/v1/audit-log",
    query: {
      ...LIST_QUERY,
      action: /^[a-z_.]{1,60}$/,
      entityType: /^[a-z_]{1,30}$/,
    },
  },
]);

export interface MatchedRoute {
  route: ProxyRoute;
  /** The upstream path (starts with `/v1/`), rebuilt from the matched segments. */
  upstreamPath: string;
}

/**
 * Matches an already-parsed pathname that starts with `/v1/`. Returns null for anything that is not an exact match of an
 * allowlisted pair: other methods, other paths, a trailing slash, an empty segment, an encoded or odd character.
 */
export function matchRoute(method: string, pathname: string): MatchedRoute | null {
  // Whole-string checks first: one clear refusal for every kind of oddity.
  if (!/^\/[A-Za-z0-9_\-/.]*$/.test(pathname)) return null; // no %, no backslash, no space, no non-ASCII
  const segments = pathname.split("/");
  if (segments.some((s, i) => i > 0 && (s === "" || s === "." || s === ".."))) return null;

  for (const route of PROXY_ROUTES) {
    if (route.method !== method) continue;
    const pattern = route.pattern.split("/");
    if (pattern.length !== segments.length) continue;
    let ok = true;
    const rebuilt: string[] = [];
    for (let i = 0; i < pattern.length; i += 1) {
      const want = pattern[i] as string;
      const have = segments[i] as string;
      if (want.startsWith(":")) {
        const rule = route.params?.[want.slice(1)];
        if (rule === undefined || !rule.test(have)) {
          ok = false;
          break;
        }
      } else if (want !== have) {
        ok = false;
        break;
      }
      rebuilt.push(have);
    }
    if (ok) return { route, upstreamPath: rebuilt.join("/") };
  }
  return null;
}

/**
 * The query string to send upstream, rebuilt from the allowed keys in a fixed order, or null when the request has a key
 * the route does not take, a key twice, or a value of the wrong shape. A route with no `query` rules takes none.
 */
export function buildQuery(route: ProxyRoute, search: URLSearchParams): string | null {
  const rules = route.query ?? {};
  const seen = new Set<string>();
  for (const [key, value] of search) {
    const rule = rules[key];
    if (rule === undefined || seen.has(key) || !rule.test(value)) return null;
    seen.add(key);
  }
  const out = new URLSearchParams();
  for (const key of Object.keys(rules)) {
    const value = search.get(key);
    if (value !== null) out.set(key, value);
  }
  const text = out.toString();
  return text === "" ? "" : `?${text}`;
}
