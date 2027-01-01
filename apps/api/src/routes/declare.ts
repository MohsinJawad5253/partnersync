// Route declarations (ADR 0025): the only way to add a route. One declaration drives the Express registration, the
// request pipeline, the input and output validation and the OpenAPI document, so they cannot drift apart.
//
//   export const listMembers = defineRoute({
//     method: "get",
//     path: "/v1/members",
//     summary: "List the members of the organisation",
//     auth: "org",
//     permission: "member.list",           // required for auth "org", refused for the other two
//     response: z.strictObject({ members: z.array(memberSchema) }),
//     handler: (ctx) => ctx.withOrg(async (tx) => ({ members: await load(tx) })),
//   });
//
// Use `z.strictObject` for inputs and responses: an unexpected input field is refused (400) and a handler that returns
// a field the schema does not list fails (500) instead of leaking it.
//
// Express 5 (5.3.0, path-to-regexp 8): a handler that returns a rejected promise or throws reaches the error handler
// by itself, so handlers need no try/catch or next(). Paths use `:name` for parameters; wildcards and optional groups
// are refused here because the OpenAPI conversion does not support them.
// Source: https://expressjs.com/en/guide/error-handling.html and https://expressjs.com/en/guide/migrating-5.html
// (checked 2026-12-30).
import { ORGANIZATION_HEADER, type ErrorCode } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { isAction, type Action } from "@partnersync/domain";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { ApiError } from "../errors.js";
import { getRequestId } from "../middleware.js";
import {
  assertTrustedOrigin,
  authorizeOrg,
  needsOriginCheck,
  type OrgContext,
  type ResolvedSession,
} from "../pipeline.js";
import {
  enforceRateLimit,
  visitorAddress,
  type RateLimiter,
  type RouteLimitName,
} from "../rate-limit.js";

export type AuthMode = "public" | "session" | "org";
export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

/** What every handler gets. There is deliberately no `req`: input comes only from the validated parts below. */
interface BaseContext<P, Q, B> {
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  readonly requestId: string;
  /** The client address as Express reports it (honours `trust proxy` only when configured). */
  readonly ip: string;
  readonly deps: AppDeps;
  /** Sets a response header. */
  setHeader(name: string, value: string): void;
}

interface SessionContext {
  readonly session: ResolvedSession;
}

interface OrgRouteContext extends SessionContext {
  /** Actor, organisation, membership and role, from the session and the header check. Never from the body. */
  readonly org: OrgContext;
  /** `db.withOrg(org.organizationId, fn)`: the handler cannot pick another organisation. */
  withOrg<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export type RouteContext<A extends AuthMode, P, Q, B> = BaseContext<P, Q, B> &
  (A extends "org" ? OrgRouteContext : A extends "session" ? SessionContext : object);

interface RouteSpec<
  A extends AuthMode,
  P extends z.ZodType,
  Q extends z.ZodType,
  B extends z.ZodType,
  R extends z.ZodType,
> {
  method: HttpMethod;
  /** Express syntax, e.g. `/v1/invitations/:token`. */
  path: string;
  summary: string;
  auth: A;
  params?: P;
  query?: Q;
  body?: B;
  /** Omit for a route that answers 204 No Content. */
  response?: R;
  /** Success status when `response` is set. Default 200. */
  status?: 200 | 201;
  /**
   * Checked first, keyed by client address. A name (`RouteLimitName`, rate-limit.ts) takes the limiter of the running
   * application (`deps.routeLimits`), so counters are never shared between applications; a limiter object is used as is.
   */
  rateLimit?: RateLimiter | RouteLimitName;
  /** Error codes the handler itself can send besides the ones every route can (they appear in the OpenAPI document). */
  errors?: readonly ErrorCode[];
  handler: (
    ctx: RouteContext<A, z.output<P>, z.output<Q>, z.output<B>>,
  ) => Promise<z.input<R>> | z.input<R>;
}

type PermissionFor<A extends AuthMode> = A extends "org"
  ? { permission: Action }
  : { permission?: undefined };

/** A declared route with its types erased. This is what the app registers and the tests and OpenAPI read. */
export interface RouteDefinition {
  readonly method: HttpMethod;
  readonly path: string;
  readonly summary: string;
  readonly auth: AuthMode;
  readonly permission: Action | undefined;
  readonly params: z.ZodType | undefined;
  readonly query: z.ZodType | undefined;
  readonly body: z.ZodType | undefined;
  readonly response: z.ZodType | undefined;
  readonly status: 200 | 201 | 204;
  readonly rateLimit: RateLimiter | RouteLimitName | undefined;
  readonly errors: readonly ErrorCode[];
  readonly handler: (ctx: never) => unknown;
}

/**
 * Names that must never be an input field: the actor and the organisation come from the session and the header
 * (ADR 0025), so a schema that lets a client send them is a bug. Compared without case, underscores and dashes.
 * A target (`:membershipId` in the path, a `role` to assign) is fine; only "who is acting" and "in which
 * organisation" are reserved.
 */
const RESERVED_INPUT_NAMES = new Set([
  "organizationid",
  "orgid",
  "organization",
  "actor",
  "actorid",
  "actoruserid",
  "createdby",
  "createdbyuserid",
]);

const PATH_PARAM = /:([A-Za-z0-9_]+)/g;

function assertNoReservedFields(where: string, schema: z.ZodType | undefined): void {
  if (!(schema instanceof z.ZodObject)) return;
  for (const key of Object.keys(schema.shape)) {
    if (RESERVED_INPUT_NAMES.has(key.toLowerCase().replace(/[_-]/g, ""))) {
      throw new Error(
        `Route ${where} must not accept "${key}": the actor and the organisation come from the session and the header`,
      );
    }
  }
}

export function pathParamNames(path: string): string[] {
  return [...path.matchAll(PATH_PARAM)].map((m) => m[1] ?? "");
}

function assertDeclaration(route: RouteDefinition): void {
  const label = `${route.method.toUpperCase()} ${route.path}`;
  if (!route.path.startsWith("/") || /[*{}()?+]/.test(route.path)) {
    throw new Error(
      `Route ${label}: the path must start with "/" and use only literal text and :name parameters`,
    );
  }
  if (route.auth === "org") {
    if (!isAction(route.permission)) {
      throw new Error(
        `Route ${label}: an org route must declare a permission from the permission matrix`,
      );
    }
  } else if (route.permission !== undefined) {
    throw new Error(`Route ${label}: only an org route declares a permission`);
  }
  const names = pathParamNames(route.path);
  if (route.params instanceof z.ZodObject) {
    const declared = Object.keys(route.params.shape).sort().join(",");
    if (declared !== [...names].sort().join(",")) {
      throw new Error(`Route ${label}: the params schema must list exactly the path parameters`);
    }
  } else if (names.length > 0) {
    throw new Error(
      `Route ${label}: declare a params schema (z.strictObject) for ${names.join(", ")}`,
    );
  }
  assertNoReservedFields(`${label} params`, route.params);
  assertNoReservedFields(`${label} query`, route.query);
  assertNoReservedFields(`${label} body`, route.body);
}

export function defineRoute<
  A extends AuthMode,
  P extends z.ZodType = z.ZodUndefined,
  Q extends z.ZodType = z.ZodUndefined,
  B extends z.ZodType = z.ZodUndefined,
  R extends z.ZodType = z.ZodVoid,
>(spec: RouteSpec<A, P, Q, B, R> & PermissionFor<A>): RouteDefinition {
  const route: RouteDefinition = {
    method: spec.method,
    path: spec.path,
    summary: spec.summary,
    auth: spec.auth,
    permission: spec.permission,
    params: spec.params,
    query: spec.query,
    body: spec.body,
    response: spec.response,
    status: spec.response === undefined ? 204 : (spec.status ?? 200),
    rateLimit: spec.rateLimit,
    errors: spec.errors ?? [],
    handler: spec.handler as (ctx: never) => unknown,
  };
  assertDeclaration(route);
  return route;
}

function parseInput(
  where: "params" | "query" | "body",
  schema: z.ZodType | undefined,
  value: unknown,
): unknown {
  if (schema === undefined) return undefined;
  const parsed = schema.safeParse(value);
  // No issue text goes to the client: Zod messages can quote keys the caller chose.
  if (!parsed.success) throw new ApiError("validation_failed", `The request ${where} is not valid`);
  return parsed.data;
}

async function run(
  route: RouteDefinition,
  deps: AppDeps,
  req: Request,
  res: Response,
): Promise<void> {
  if (route.rateLimit !== undefined) {
    enforceRateLimit(
      typeof route.rateLimit === "string" ? deps.routeLimits[route.rateLimit] : route.rateLimit,
      req,
      deps.config.proxySecret,
    );
  }

  // 1. session
  let session: ResolvedSession | null = null;
  if (route.auth !== "public") {
    session = await deps.sessionResolver({ headers: req.headers });
    if (session === null) throw new ApiError("unauthenticated", "Authentication is required");
    // A sliding cookie session: the browser cookie must slide with it (see auth/session-resolver.ts).
    for (const cookie of session.setCookies ?? []) res.append("Set-Cookie", cookie);
  }

  // 2. CSRF
  if (needsOriginCheck(req.method, session, req.headers)) {
    assertTrustedOrigin(req.get("Origin"), deps.config.trustedOrigins);
  }

  // 3. to 5. header, membership (every request, no cache), permission
  let org: OrgContext | undefined;
  if (route.auth === "org") {
    if (session === null || route.permission === undefined)
      throw new Error("org route without session or permission");
    org = await authorizeOrg(
      session.userId,
      req.get(ORGANIZATION_HEADER),
      route.permission,
      deps.membershipResolver,
    );
  }

  const params = parseInput("params", route.params, req.params);
  const query = parseInput("query", route.query, req.query);
  const body = parseInput("body", route.body, req.body);

  const orgId = org?.organizationId;
  const context = {
    params,
    query,
    body,
    requestId: getRequestId(res),
    ip: visitorAddress(req, deps.config.proxySecret) ?? "unknown",
    deps,
    setHeader: (name: string, value: string) => void res.setHeader(name, value),
    ...(session !== null ? { session } : {}),
    ...(org !== undefined && orgId !== undefined
      ? { org, withOrg: <T>(fn: (tx: Tx) => Promise<T>) => deps.db.withOrg(orgId, fn) }
      : {}),
  };

  const result = await route.handler(context as never);

  if (route.response === undefined) {
    res.status(204).end();
    return;
  }
  const parsed = route.response.safeParse(result);
  if (!parsed.success) {
    // Paths only: the issue text can quote the value that failed.
    deps.logger.error("response_schema_mismatch", {
      requestId: context.requestId,
      route: `${route.method.toUpperCase()} ${route.path}`,
      fields: parsed.error.issues.map((issue) => issue.path.join(".")),
    });
    throw new Error("The handler's response does not match its declared schema");
  }
  res.status(route.status).json(parsed.data);
}

/** Registers the routes on a router. A duplicate method and path is refused. */
export function mountRoutes(
  router: Router,
  routes: readonly RouteDefinition[],
  deps: AppDeps,
): void {
  const seen = new Set<string>();
  for (const route of routes) {
    assertDeclaration(route);
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) throw new Error(`Route ${key.toUpperCase()} is declared twice`);
    seen.add(key);
    router[route.method](route.path, (req, res) => run(route, deps, req, res));
  }
}
