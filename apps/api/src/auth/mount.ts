// Mounts Better Auth on the Express app (P1-06). Used as `mountBeforeBody` in createApp (app.ts, extension point 3).
//
// Why before the body parser: Better Auth reads the raw request stream itself, and a body parser would have consumed it.
// The docs say so: "Mount the Better Auth handler before body-parsing middleware such as express.json()"
// (https://www.better-auth.com/docs/integrations/express, read 2026-12-30). Express 5 (path-to-regexp 8) needs a NAMED
// wildcard, `/v1/auth/*splat`; the Express 4 form `/v1/auth/*` is a syntax error in Express 5 (same page, and
// https://expressjs.com/en/guide/migrating-5.html, "Path route matching syntax", read 2026-12-30). `toNodeHandler` comes
// from `better-auth/node`.
//
// Whatever is mounted here is NOT covered by the declared-route pipeline (routes/declare.ts), so this module brings
// its own checks, in this order, for every request under /v1/auth:
//   1. allowlist   only the exact (method, path) pairs of endpoints.ts reach Better Auth; the rest get the generic 404
//   2. rate limit  per endpoint, keyed on `req.ip` (honours TRUST_PROXY only when configured, rate-limit.ts)
//   3. CSRF        a request that changes data and carries a Cookie header needs an Origin from TRUSTED_ORIGINS (the same
//                  rule as pipeline.ts); Better Auth repeats the check with its own trustedOrigins
//   4. body        a body must be JSON and at most MAX_BODY_BYTES with a Content-Length (no chunked bodies): Better Auth's
//                  Node adapter has no size limit of its own
// Failures of the credential endpoints are logged as an event with the request id and a reason code only.
import { toNodeHandler } from "better-auth/node";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { Config } from "../config.js";
import { ApiError, notFound } from "../errors.js";
import type { Logger } from "../logger.js";
import { getRequestId } from "../middleware.js";
import { assertTrustedOrigin, needsOriginCheck } from "../pipeline.js";
import {
  createRateLimiter,
  enforceRateLimit,
  type RateLimiter,
  type RateLimiterOptions,
} from "../rate-limit.js";
import type { ExternalRoute } from "../routes/inspect.js";
import type { PartnerSyncAuth } from "./create-auth.js";
import {
  ALLOWED_AUTH_ENDPOINTS,
  AUTH_BASE_PATH,
  findAllowedEndpoint,
  type AllowedAuthEndpoint,
} from "./endpoints.js";

export const MAX_BODY_BYTES = 16 * 1024;

export type AuthLimitName = AllowedAuthEndpoint["limit"];
export type AuthLimits = Record<AuthLimitName, Pick<RateLimiterOptions, "limit" | "windowMs">>;

/**
 * Per address and per process (ADR 0025: in memory, one instance on the free tier). Not per account: a distributed
 * guessing attack on one account is not stopped by this (a known limit, documented in apps/api/README.md).
 */
export const DEFAULT_AUTH_LIMITS: AuthLimits = Object.freeze({
  signIn: { limit: 10, windowMs: 10 * 60_000 },
  signUp: { limit: 5, windowMs: 60 * 60_000 },
  changePassword: { limit: 10, windowMs: 10 * 60_000 },
  session: { limit: 300, windowMs: 60_000 },
});

export interface MountAuthOptions {
  auth: PartnerSyncAuth;
  config: Pick<Config, "trustedOrigins" | "proxySecret">;
  logger: Logger;
  limits?: Partial<AuthLimits>;
  /** Milliseconds since the epoch; tests control the rate limit windows with it. */
  now?: () => number;
}

/** The event names for the endpoints whose failures are logged. No email, password or token is ever a field. */
const FAILURE_EVENTS: Readonly<Record<string, string>> = {
  "/sign-in/email": "auth.sign_in_failed",
  "/sign-up/email": "auth.sign_up_failed",
  "/change-password": "auth.change_password_failed",
};

/** A coarse reason from the status alone: enough to count failures, nothing that depends on who was asking. */
export function failureReason(status: number): string {
  if (status === 401) return "invalid_credentials";
  if (status === 429) return "rate_limited";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status >= 500) return "server_error";
  return "invalid_request";
}

function relativePath(req: Request): string | null {
  const prefix = `${AUTH_BASE_PATH}/`;
  // Case-sensitive on purpose: Express matches routes case-insensitively, Better Auth does not.
  return req.path.startsWith(prefix) ? req.path.slice(AUTH_BASE_PATH.length) : null;
}

function jsonContent(contentType: string | undefined): boolean {
  return contentType !== undefined && /^application\/json\s*(;|$)/i.test(contentType.trim());
}

/** Body rules (4 above). Throws ApiError. */
export function assertBodyAllowed(req: Pick<Request, "method" | "headers">): void {
  if (req.method === "GET") return;
  const {
    "content-length": length,
    "transfer-encoding": encoding,
    "content-type": type,
  } = req.headers;
  if (encoding !== undefined) {
    throw new ApiError("bad_request", "A request body needs a Content-Length");
  }
  if (length === undefined || length === "0") return; // no body: nothing to read or limit
  if (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES) {
    throw new ApiError("payload_too_large", "The request body is too large");
  }
  if (!jsonContent(type)) {
    throw new ApiError("bad_request", "The request body must be JSON");
  }
}

export function mountAuth(app: Express, options: MountAuthOptions): void {
  const { auth, config, logger } = options;
  const limiters = Object.fromEntries(
    (Object.keys(DEFAULT_AUTH_LIMITS) as AuthLimitName[]).map((name) => [
      name,
      createRateLimiter({
        ...DEFAULT_AUTH_LIMITS[name],
        ...options.limits?.[name],
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
    ]),
  ) as Record<AuthLimitName, RateLimiter>;
  const handler = toNodeHandler(auth);

  const gate: RequestHandler = (req, res, next) => {
    const path = relativePath(req);
    const endpoint = path === null ? undefined : findAllowedEndpoint(req.method, path);
    if (path === null || endpoint === undefined) {
      next(notFound());
      return;
    }
    res.locals["authEndpoint"] = endpoint;
    const event = FAILURE_EVENTS[endpoint.path];
    if (event !== undefined) {
      res.on("finish", () => {
        if (res.statusCode < 400) return;
        logger.warn(event, {
          requestId: getRequestId(res),
          status: res.statusCode,
          reason: failureReason(res.statusCode),
        });
      });
    }
    next();
  };

  const protect: RequestHandler = (req, res, next) => {
    try {
      const endpoint = res.locals["authEndpoint"] as AllowedAuthEndpoint;
      enforceRateLimit(limiters[endpoint.limit], req, config.proxySecret);
      if (needsOriginCheck(req.method, null, req.headers)) {
        assertTrustedOrigin(req.get("Origin"), config.trustedOrigins);
      }
      assertBodyAllowed(req);
      next();
    } catch (error) {
      next(error);
    }
  };

  const forward = (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

  // Express 5 names the wildcard (`*splat`); it matches everything below /v1/auth but not /v1/auth itself.
  app.all(`${AUTH_BASE_PATH}/*splat`, gate, protect, forward);
}

/**
 * Listed in the route coverage test (routes/coverage.test.ts): the one Express registration of the mount, and what it
 * lets through. Each endpoint is marked `public` or `session` in endpoints.ts.
 */
export const AUTH_EXTERNAL_ROUTES: readonly ExternalRoute[] = [
  {
    method: "*",
    path: `${AUTH_BASE_PATH}/*splat`,
    auth: "public",
    reason:
      "Better Auth handler. It forwards only the allowlisted endpoints of auth/endpoints.ts (public: " +
      ALLOWED_AUTH_ENDPOINTS.filter((e) => e.auth === "public")
        .map((e) => `${e.method} ${e.path}`)
        .join(", ") +
      "; session: " +
      ALLOWED_AUTH_ENDPOINTS.filter((e) => e.auth === "session")
        .map((e) => `${e.method} ${e.path}`)
        .join(", ") +
      "), each with its own rate limit, CSRF origin check and body limit (auth/mount.ts)",
  },
];
