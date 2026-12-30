// createApp: builds the Express application. No I/O happens here; the caller (server.ts, a test) supplies the
// database, the logger and the session resolver.
//
// Order of the middleware chain (it matters; do not reorder without reading this):
//   1. request id, response headers (nosniff, no-store, no-referrer), request log
//   2. blocked routes (GET /v1/auth/reset-password/:token): answered here, before anything below can see them
//   3. EXTENSION POINT `mountBeforeBody(app)`: handlers that must read the raw request body themselves, such as
//      Better Auth in P1-06 (`app.all("/v1/auth/*splat", toNodeHandler(auth))`). That it must come before
//      `express.json()` is the task text of P1-06 and ADR 0004; its docs were NOT checked in P1-05 (unverified), so
//      P1-06 must confirm the mounting API and the Express 5 path syntax against the Better Auth docs.
//      Whatever is mounted here is NOT covered by the declared-route pipeline, so it must be listed as an
//      ExternalRoute in the route coverage test, and it brings its own CSRF and rate limit (use
//      `rateLimitMiddleware` from rate-limit.ts).
//   4. JSON body parser, limited to 100 kB
//   5. the declared routes (routes/declare.ts): session, CSRF, header, membership, permission, validation, handler
//   6. 404 for everything else, then the single error handler
import express, { type Express } from "express";
import type { Db } from "@partnersync/db";
import { unavailableResetAuth, type ResetAuth } from "./auth/reset-token.js";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { createLogger, type Logger } from "./logger.js";
import {
  errorHandler,
  notFoundHandler,
  requestId,
  requestLogger,
  responseHeaders,
} from "./middleware.js";
import {
  createDbMembershipResolver,
  type MembershipResolver,
  type SessionResolver,
} from "./pipeline.js";
import { createRouteLimiters, type RouteLimitOptions } from "./rate-limit.js";
import { blockedAuthRoutes } from "./routes/blocked.js";
import { mountRoutes, type RouteDefinition } from "./routes/declare.js";
import { appRoutes } from "./routes/index.js";

export const BODY_LIMIT = "100kb";

export interface CreateAppOptions {
  config: Config;
  db: Db;
  sessionResolver: SessionResolver;
  /** Default: ps_identity.get_membership through `db`, on every request. */
  membershipResolver?: MembershipResolver;
  /** Better Auth, for the reset links (P1-09). Default: an object whose every call fails. */
  auth?: ResetAuth;
  logger?: Logger;
  now?: () => Date;
  /** Overrides for the limits of the routes that name one (tests; the defaults are in rate-limit.ts). */
  routeLimits?: RouteLimitOptions;
  /** Milliseconds since the epoch for those limits' windows (tests). */
  rateLimitNow?: () => number;
  /** Routes added to the built-in ones (tests use this; later tasks add theirs to routes/index.ts instead). */
  extraRoutes?: readonly RouteDefinition[];
  /** The extension point described at the top of this file. */
  mountBeforeBody?: (app: Express) => void;
}

export function createApp(options: CreateAppOptions): Express {
  const { config, db } = options;
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const routes = [...appRoutes, ...(options.extraRoutes ?? [])];
  const deps: AppDeps = {
    config,
    db,
    logger,
    now: options.now ?? (() => new Date()),
    routeLimits: createRouteLimiters(options.routeLimits, options.rateLimitNow),
    sessionResolver: options.sessionResolver,
    membershipResolver: options.membershipResolver ?? createDbMembershipResolver(db),
    auth: options.auth ?? unavailableResetAuth,
    routes,
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);
  // `false` unless TRUST_PROXY is a hop count: then a forged X-Forwarded-For cannot change req.ip (rate-limit.ts).
  app.set("trust proxy", config.trustProxy);

  app.use(requestId, responseHeaders, requestLogger(logger));
  app.use(blockedAuthRoutes());
  options.mountBeforeBody?.(app);
  app.use(express.json({ limit: BODY_LIMIT }));

  const router = express.Router();
  mountRoutes(router, routes, deps);
  app.use(router);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
