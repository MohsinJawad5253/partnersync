// The session resolver of the request pipeline (pipeline.ts, step 1), backed by Better Auth.
//
// `auth.api.getSession({ headers })` is the call the docs give for reading a session on the server
// (https://www.better-auth.com/docs/integrations/express, "Getting the User Session", read 2026-12-30). It reads the
// signed session cookie, or a `Authorization: Bearer <signed token>` header through the bearer plugin, and looks the
// session up in the database on every call (there is no cookie cache, ADR 0004 condition 1), so a revoked, expired or
// deleted session is refused on the very next request.
//
// How `via` is decided, exactly: an `Authorization: Bearer ...` header means the caller is a bearer client, and then the
// Cookie header is NOT shown to Better Auth. So when `via` says "bearer" only the bearer token can have authenticated
// the request, and the CSRF check (which a bearer request skips) cannot be sidestepped by a cookie that happens to be
// valid. Anything else is "cookie".
//
// Sliding sessions: Better Auth extends a session in the database when it is older than `updateAge` and returns a fresh
// `Set-Cookie`. The caller of this resolver (the route pipeline) puts those cookies on the response, so the browser
// cookie slides with the session. A bearer token has no cookie; its expiry lives in the database.
import { fromNodeHeaders } from "better-auth/node";
import type { IncomingHttpHeaders } from "node:http";
import type { ResolvedSession, SessionResolver } from "../pipeline.js";
import type { PartnerSyncAuth } from "./create-auth.js";

const BEARER = /^bearer\s+\S/i;

export function isBearerRequest(headers: IncomingHttpHeaders): boolean {
  const value = headers.authorization;
  return typeof value === "string" && BEARER.test(value);
}

export function createSessionResolver(auth: Pick<PartnerSyncAuth, "api">): SessionResolver {
  return async ({ headers }): Promise<ResolvedSession | null> => {
    const bearerRequest = isBearerRequest(headers);
    const visible: IncomingHttpHeaders = { ...headers };
    if (bearerRequest) delete visible.cookie;
    const result = await auth.api.getSession({
      headers: fromNodeHeaders(visible),
      returnHeaders: true,
    });
    const session = result.response;
    if (session === null || session === undefined) return null;
    const setCookies = bearerRequest ? [] : result.headers.getSetCookie();
    return {
      userId: session.user.id,
      via: bearerRequest ? "bearer" : "cookie",
      user: { name: session.user.name, email: session.user.email },
      ...(setCookies.length > 0 ? { setCookies } : {}),
    };
  };
}
