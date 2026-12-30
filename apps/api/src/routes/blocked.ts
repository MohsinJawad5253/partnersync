// Routes that are answered by Express itself, before anything else can see the request.
//
// GET /v1/auth/reset-password/:token (ADR 0004 condition, task P1-06): Better Auth would answer this URL by redirecting
// to the app with the reset token in the query string. We do not use that flow (reset links are created by an Admin and
// used through our own route, ADR 0025), so the GET is refused here with the same 404 as any unknown route. It is
// registered before the extension point where Better Auth is mounted, so a valid token never reaches Better Auth.
// The request log records only the route pattern, never the path, so the token is not logged.
import { Router } from "express";
import { notFound } from "../errors.js";
import type { ExternalRoute } from "./inspect.js";

export const RESET_PASSWORD_BLOCK_PATH = "/v1/auth/reset-password/:token";

export function blockedAuthRoutes(): Router {
  const router = Router();
  router.get(RESET_PASSWORD_BLOCK_PATH, (_req, _res, next) => next(notFound()));
  return router;
}

/** Listed for the route coverage check: not part of the API surface, so not in the OpenAPI document. */
export const BLOCKED_ROUTES: readonly ExternalRoute[] = [
  {
    method: "GET",
    path: RESET_PASSWORD_BLOCK_PATH,
    auth: "public",
    reason: "Blocks Better Auth's GET reset-password redirect before Better Auth is mounted",
  },
];
