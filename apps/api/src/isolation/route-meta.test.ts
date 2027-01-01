// P1-11, the route meta-test. Every route the application has must have an isolation case (test-support/isolation/
// cases-data.ts), every case must have a route, and the places that list routes must agree. It needs no database, so it
// runs in `pnpm test` (and therefore in `pnpm check` and in CI) as well as in `pnpm test:db`. The negative tests show that
// it fails, by route name, for a route that has no case, for a bare Express route, for a stale case and for a case of the
// wrong kind.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ALLOWED_AUTH_ENDPOINTS, AUTH_BASE_PATH } from "../auth/endpoints.js";
import { composeApp } from "../compose.js";
import { silentLogger } from "../logger.js";
import { appRoutes } from "../routes/index.js";
import { defineRoute, type RouteDefinition } from "../routes/declare.js";
import { listRegisteredRoutes } from "../routes/inspect.js";
import { makeTestApp, testConfig } from "../test-support/app.js";
import { CASES } from "../test-support/isolation/cases-data.js";
import type { CaseRegistry, RouteCase } from "../test-support/isolation/cases.js";
import {
  collectRoutes,
  findRouteCaseProblems,
  openApiOperations,
  type FileReader,
  type RouteSources,
} from "../test-support/isolation/route-meta.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const files: FileReader = {
  read: (path) => (existsSync(ROOT + path) ? readFileSync(ROOT + path, "utf8") : undefined),
};

/** The real sources: the application as the server composes it (lazy pools, no database is touched). */
async function realSources(
  options: { extraRoutes?: RouteDefinition[] } = {},
): Promise<RouteSources> {
  const extra = options.extraRoutes ?? [];
  const runtime = composeApp(testConfig(), { logger: silentLogger, extraRoutes: extra });
  try {
    const doc = (await request(runtime.app).get("/v1/openapi.json")).body;
    return {
      declared: [...appRoutes, ...extra],
      registered: listRegisteredRoutes(runtime.app),
      openapi: openApiOperations(doc),
      auth: ALLOWED_AUTH_ENDPOINTS,
      authBasePath: AUTH_BASE_PATH,
    };
  } finally {
    await runtime.close();
  }
}

const widget = defineRoute({
  method: "get",
  path: "/v1/widgets/:widgetId",
  summary: "A route added later",
  auth: "org",
  permission: "org.view",
  params: z.strictObject({ widgetId: z.string() }),
  response: z.strictObject({ ok: z.literal(true) }),
  handler: () => ({ ok: true as const }),
});

describe("every route has an isolation case", () => {
  it("the real application: no route without a case, no case without a route, every covered claim resolves", async () => {
    expect(findRouteCaseProblems(await realSources(), CASES, files)).toEqual([]);
  });

  it("the registry names exactly the routes of the declarations, the Express router, the OpenAPI document and the auth allowlist", async () => {
    const sources = await realSources();
    const keys = [...collectRoutes(sources).keys()].sort();
    expect(Object.keys(CASES).sort()).toEqual(keys);
    // The sources are independent: each lists every declared route.
    expect(keys).toEqual(
      expect.arrayContaining(appRoutes.map((r) => `${r.method.toUpperCase()} ${r.path}`)),
    );
    expect(sources.openapi).toHaveLength(appRoutes.length);
    expect(keys.filter((k) => k.includes("/v1/auth/"))).toHaveLength(
      ALLOWED_AUTH_ENDPOINTS.length + 1,
    );
  });

  it("every organisation route has an organisation case, and every route with an id has a target", () => {
    for (const route of appRoutes) {
      const entry = CASES[`${route.method.toUpperCase()} ${route.path}`];
      if (route.auth === "org") expect(entry?.kind, route.path).toBe("org");
      if (route.path.includes(":") && entry?.kind === "org") {
        expect(entry.target, route.path).toBeDefined();
        expect(entry.unknown, route.path).toBeDefined();
      }
    }
  });
});

describe("the meta-test can fail (negative tests)", () => {
  it("a new route without a case is named, with the places that know it", async () => {
    const sources = await realSources({ extraRoutes: [widget] });
    const problems = findRouteCaseProblems(sources, CASES, files);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^GET \/v1\/widgets\/:widgetId: no isolation case\. Add an entry for it to /,
    );
    expect(problems[0]).toContain("declared, express, openapi");
  });

  it("a bare Express route that nobody declared is named too", () => {
    const { app } = makeTestApp({
      extraRoutes: [],
      mountBeforeBody: (a) =>
        void a.get("/v1/sneaky", (_req, res) => void res.json({ leaked: true })),
    });
    const sources: RouteSources = {
      declared: appRoutes,
      registered: listRegisteredRoutes(app),
      openapi: openApiOperations({ paths: {} }),
      auth: [],
      authBasePath: AUTH_BASE_PATH,
    };
    const problems = findRouteCaseProblems(sources, {}, files);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("GET /v1/sneaky: no isolation case"),
        "GET /v1/sneaky: registered in Express but not declared",
      ]),
    );
  });

  it("a case for a route that was removed is named", async () => {
    const cases: CaseRegistry = {
      ...CASES,
      "GET /v1/gone": { kind: "public", note: "x", path: "/v1/gone" },
    };
    expect(findRouteCaseProblems(await realSources(), cases, files)).toEqual([
      "GET /v1/gone: an isolation case for a route that no longer exists",
    ]);
  });

  it("an organisation route cannot be waved through as covered, and a route with an id needs the org kind", async () => {
    const covered = {
      kind: "covered" as const,
      reason: "x".repeat(50),
      by: [{ file: "apps/api/src/members/members.db.test.ts", title: "two organisations" }],
    };
    const cases: CaseRegistry = {
      ...CASES,
      "GET /v1/members": covered,
      "PATCH /v1/members/:userId": covered,
    };
    const problems = findRouteCaseProblems(await realSources(), cases, files);
    expect(problems).toEqual(
      expect.arrayContaining([
        'GET /v1/members: an organisation route needs an "org" case (it is "covered")',
        'PATCH /v1/members/:userId: an organisation route needs an "org" case (it is "covered")',
        'PATCH /v1/members/:userId: a route that takes an id needs an "org" case that tries another organisation\'s id',
      ]),
    );
  });

  it("a covered claim whose test file or title is gone, or that has no reason, fails", async () => {
    const cases: CaseRegistry = {
      ...CASES,
      "POST /v1/reset-links/use": {
        kind: "covered",
        reason: "short",
        by: [
          { file: "apps/api/src/does-not-exist.db.test.ts", title: "anything" },
          {
            file: "apps/api/src/reset-links/reset-links.db.test.ts",
            title: "a title nobody wrote",
          },
        ],
      },
    };
    expect(findRouteCaseProblems(await realSources(), cases, files)).toEqual([
      "POST /v1/reset-links/use: a covered case needs a real reason",
      "POST /v1/reset-links/use: covered by apps/api/src/does-not-exist.db.test.ts, which does not exist",
      'POST /v1/reset-links/use: apps/api/src/reset-links/reset-links.db.test.ts has no test titled like "a title nobody wrote"',
    ]);
  });

  it("an organisation case that forgot the ids to compare, or declares a target for a route without an id, fails", async () => {
    const base = CASES["GET /v1/members"];
    if (base?.kind !== "org") throw new Error("test setup");
    const cases: CaseRegistry = {
      ...CASES,
      "GET /v1/members": {
        ...base,
        expected: undefined,
        listed: undefined,
        target: () => "x",
        unknown: () => "y",
      } as unknown as RouteCase,
      "PATCH /v1/members/:userId": (() => {
        const patch = CASES["PATCH /v1/members/:userId"];
        if (patch?.kind !== "org") throw new Error("test setup");
        return { ...patch, target: undefined } as unknown as RouteCase;
      })(),
    };
    expect(findRouteCaseProblems(await realSources(), cases, files)).toEqual([
      "GET /v1/members: the route takes no id, so the case must not declare a target",
      "GET /v1/members: a read needs listed() and expected() so the exact ids are compared",
      "PATCH /v1/members/:userId: the case needs target() and unknown() because the route takes an id",
    ]);
  });

  it("the sources must agree: a declared route missing from the OpenAPI document is named", async () => {
    const sources = await realSources();
    const problems = findRouteCaseProblems(
      { ...sources, openapi: sources.openapi.filter((o) => o.path !== "/v1/members") },
      CASES,
      files,
    );
    expect(problems).toContain("GET /v1/members: declared but missing from /v1/openapi.json");
  });
});
