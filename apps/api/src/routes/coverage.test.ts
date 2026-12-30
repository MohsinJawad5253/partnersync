// Owner rule 3: a test fails when a route has no declared permission or no explicit public marking.
// It walks what Express REALLY registered, so a route added with a bare `app.get` is caught too.
import express from "express";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ALLOWED_AUTH_ENDPOINTS } from "../auth/endpoints.js";
import { AUTH_EXTERNAL_ROUTES, mountAuth } from "../auth/mount.js";
import { composeApp } from "../compose.js";
import { silentLogger } from "../logger.js";
import { makeTestApp, testConfig, testRoutes } from "../test-support/app.js";
import { BLOCKED_ROUTES } from "./blocked.js";
import { defineRoute, type RouteDefinition } from "./declare.js";
import { appRoutes } from "./index.js";
import { findRouteProblems, listRegisteredRoutes, type ExternalRoute } from "./inspect.js";

/** The routes of P1-07 in registration order (between the system routes and the audit log). */
const IDENTITY_ROUTES = [
  { method: "GET", path: "/v1/me" },
  { method: "GET", path: "/v1/organizations" },
  { method: "GET", path: "/v1/organization" },
  { method: "GET", path: "/v1/members" },
  { method: "PATCH", path: "/v1/members/:userId" },
  { method: "DELETE", path: "/v1/members/:userId" },
];

/** The routes of P1-08, registered after the audit log. */
const INVITATION_ROUTES = [
  { method: "POST", path: "/v1/invitations" },
  { method: "GET", path: "/v1/invitations" },
  { method: "POST", path: "/v1/invitations/:invitationId/revoke" },
  { method: "POST", path: "/v1/invitations/preview" },
  { method: "POST", path: "/v1/invitations/accept" },
];

/** The routes of P1-09, registered after the invitations. */
const RESET_LINK_ROUTES = [
  { method: "POST", path: "/v1/members/:userId/reset-links" },
  { method: "POST", path: "/v1/reset-links/use" },
];

const noop = () => ({ ok: true as const });
const response = z.strictObject({ ok: z.literal(true) });

describe("route coverage of the real application", () => {
  it("every registered route is declared, every declaration is registered, every org route has a permission", () => {
    // The real route list, no test routes: this is the one that grows with P1-06 to P1-09.
    const { app } = makeTestApp({ extraRoutes: [] });
    expect(findRouteProblems(app, appRoutes, BLOCKED_ROUTES)).toEqual([]);
  });

  it("holds for the test routes too, and every declared route has an explicit auth marking", () => {
    const { app } = makeTestApp();
    const declared = [...appRoutes, ...testRoutes];
    expect(findRouteProblems(app, declared, BLOCKED_ROUTES)).toEqual([]);
    for (const route of declared) {
      expect(["public", "session", "org"]).toContain(route.auth);
      if (route.auth === "org") expect(route.permission).toBeDefined();
    }
  });

  it("lists the routes with their methods and patterns", () => {
    const { app } = makeTestApp({ extraRoutes: [] });
    expect(listRegisteredRoutes(app)).toEqual([
      { method: "GET", path: "/v1/auth/reset-password/:token" },
      { method: "GET", path: "/v1/health" },
      { method: "GET", path: "/v1/openapi.json" },
      ...IDENTITY_ROUTES,
      { method: "GET", path: "/v1/audit-log" },
      ...INVITATION_ROUTES,
      ...RESET_LINK_ROUTES,
    ]);
  });
});

describe("with Better Auth mounted (P1-06)", () => {
  const mounted = () =>
    makeTestApp({
      extraRoutes: [],
      mountBeforeBody: (a) =>
        mountAuth(a, {
          auth: { handler: async () => new Response("{}") } as never,
          config: { trustedOrigins: [], proxySecret: undefined },
          logger: silentLogger,
        }),
    }).app;

  it("the one registration of the mount is listed as external, and the check passes with it", () => {
    expect(
      findRouteProblems(mounted(), appRoutes, [...BLOCKED_ROUTES, ...AUTH_EXTERNAL_ROUTES]),
    ).toEqual([]);
    expect(AUTH_EXTERNAL_ROUTES.map((r) => `${r.method} ${r.path} ${r.auth}`)).toEqual([
      "* /v1/auth/*splat public",
    ]);
  });

  it("holds for the application as the server composes it (real Better Auth, lazy pools)", async () => {
    const runtime = composeApp(testConfig(), { logger: silentLogger });
    try {
      expect(
        findRouteProblems(runtime.app, appRoutes, [...BLOCKED_ROUTES, ...AUTH_EXTERNAL_ROUTES]),
      ).toEqual([]);
      expect(listRegisteredRoutes(runtime.app)).toEqual([
        { method: "GET", path: "/v1/auth/reset-password/:token" },
        { method: "*", path: "/v1/auth/*splat" },
        { method: "GET", path: "/v1/health" },
        { method: "GET", path: "/v1/openapi.json" },
        ...IDENTITY_ROUTES,
        { method: "GET", path: "/v1/audit-log" },
        ...INVITATION_ROUTES,
        ...RESET_LINK_ROUTES,
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("fails when the mount is not listed (an unmarked route cannot hide behind the wildcard)", () => {
    expect(findRouteProblems(mounted(), appRoutes, BLOCKED_ROUTES)).toEqual([
      "* /v1/auth/*splat: registered but not declared (use defineRoute, or list it as external)",
    ]);
  });

  it("every endpoint the mount forwards has an explicit public or session marking, a limit and a place in the listing", () => {
    expect(ALLOWED_AUTH_ENDPOINTS.length).toBeGreaterThan(0);
    const reason = AUTH_EXTERNAL_ROUTES[0]?.reason ?? "";
    for (const endpoint of ALLOWED_AUTH_ENDPOINTS) {
      expect(["public", "session"]).toContain(endpoint.auth);
      expect(["signIn", "signUp", "changePassword", "session"]).toContain(endpoint.limit);
      expect(reason).toContain(`${endpoint.method} ${endpoint.path}`);
    }
  });
});

describe("the check can fail (negative tests)", () => {
  it("fails for a bare app.get registered outside the declarations", () => {
    const { app } = makeTestApp({
      extraRoutes: [],
      mountBeforeBody: (a) =>
        void a.get("/v1/sneaky", (_req, res) => void res.json({ leaked: true })),
    });
    expect(findRouteProblems(app, appRoutes, BLOCKED_ROUTES)).toEqual([
      "GET /v1/sneaky: registered but not declared (use defineRoute, or list it as external)",
    ]);
  });

  it("fails for a bare route added after the app was built, even on a nested router", () => {
    const { app } = makeTestApp({ extraRoutes: [] });
    const nested = express.Router();
    nested.post("/inner", (_req, res) => void res.end());
    app.use("/v1/nested", nested);
    app.post("/v1/late", (_req, res) => void res.end());
    app.all("/v1/any/*splat", (_req, res) => void res.end());
    app.use("/v1/mw", (_req, res) => void res.end());
    const problems = findRouteProblems(app, appRoutes, BLOCKED_ROUTES);
    expect(problems.map((p) => p.split(":")[0])).toEqual(
      expect.arrayContaining([
        "POST /v1/nested/inner",
        "POST /v1/late",
        "* /v1/any/*splat",
        "USE /v1/mw",
      ]),
    );
    expect(problems).toHaveLength(4);
  });

  it("passes the same routes when they are listed as external with a reason", () => {
    const { app } = makeTestApp({
      extraRoutes: [],
      mountBeforeBody: (a) => void a.all("/v1/auth/*splat", (_req, res) => void res.end()),
    });
    const external: ExternalRoute[] = [
      ...BLOCKED_ROUTES,
      { method: "*", path: "/v1/auth/*splat", auth: "public", reason: "Better Auth handler" },
    ];
    expect(findRouteProblems(app, appRoutes, external)).toEqual([]);
    expect(findRouteProblems(app, appRoutes, [...BLOCKED_ROUTES])).toHaveLength(1);
  });

  it("fails for an external route listed without a reason", () => {
    const { app } = makeTestApp({ extraRoutes: [] });
    const problems = findRouteProblems(app, appRoutes, [
      ...BLOCKED_ROUTES,
      { method: "GET", path: "/v1/x", auth: "public", reason: " " },
    ]);
    expect(problems.some((p) => p.includes("without a reason"))).toBe(true);
  });

  it("fails for a declaration that is not registered", () => {
    const { app } = makeTestApp({ extraRoutes: [] });
    const ghost = defineRoute({
      method: "get",
      path: "/v1/ghost",
      summary: "x",
      auth: "public",
      response,
      handler: noop,
    });
    expect(findRouteProblems(app, [...appRoutes, ghost], BLOCKED_ROUTES)).toEqual([
      "GET /v1/ghost: declared but not registered",
    ]);
  });

  it("fails for an org declaration without a permission and for a missing auth marking, even if defineRoute was bypassed", () => {
    const { app } = makeTestApp({ extraRoutes: [] });
    const forgedOrg = {
      ...appRoutes[0],
      method: "get",
      path: "/v1/forged",
      auth: "org",
      permission: undefined,
    } as RouteDefinition;
    const unmarked = {
      ...appRoutes[0],
      method: "get",
      path: "/v1/unmarked",
      auth: undefined,
    } as unknown as RouteDefinition;
    const problems = findRouteProblems(app, [...appRoutes, forgedOrg, unmarked], BLOCKED_ROUTES);
    expect(problems).toContain("GET /v1/forged: org route without a permission from the matrix");
    expect(problems).toContain("GET /v1/unmarked: not marked public, session or org");
  });

  it("cannot even define an org route without a permission", () => {
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x",
        summary: "x",
        auth: "org",
        response,
        handler: noop,
      } as never),
    ).toThrow(/permission/);
  });
});
