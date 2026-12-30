import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildOpenApi, errorStatuses, openApiPath } from "./openapi.js";
import { appRoutes } from "./routes/index.js";
import { makeTestApp, testRoutes } from "./test-support/app.js";

type Doc = {
  openapi: string;
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> };
};

describe("GET /v1/openapi.json", () => {
  it("is public and returns an OpenAPI 3.1 document", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/openapi.json");
    expect(res.status).toBe(200);
    const doc = res.body as Doc;
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual([
      "bearerAuth",
      "cookieAuth",
      "organizationHeader",
    ]);
    expect(JSON.stringify(doc)).not.toContain('"$schema"');
  });

  it("lists every declared route with its method, path and security marking", async () => {
    const { app } = makeTestApp();
    const doc = (await request(app).get("/v1/openapi.json")).body as Doc;
    const declared = [...appRoutes, ...testRoutes];
    expect(declared.length).toBeGreaterThan(5);
    for (const route of declared) {
      const operation = doc.paths[openApiPath(route.path)]?.[route.method];
      const label = `${route.method} ${route.path}`;
      expect(operation, label).toBeDefined();
      const security = operation?.["security"] as Record<string, string[]>[];
      if (route.auth === "public") expect(security, label).toEqual([]);
      if (route.auth === "session")
        expect(
          security.map((s) => Object.keys(s).sort()),
          label,
        ).toEqual([["cookieAuth"], ["bearerAuth"]]);
      if (route.auth === "org") {
        expect(
          security.map((s) => Object.keys(s).sort()),
          label,
        ).toEqual([
          ["cookieAuth", "organizationHeader"],
          ["bearerAuth", "organizationHeader"],
        ]);
        expect(operation?.["x-permission"], label).toBe(route.permission);
      } else {
        expect(operation?.["x-permission"], label).toBeUndefined();
      }
    }
    // and nothing else is in the document
    const documented = Object.values(doc.paths).reduce(
      (n, methods) => n + Object.keys(methods).length,
      0,
    );
    expect(documented).toBe(declared.length);
  });

  it("converts :param paths and describes parameters, bodies and responses from the Zod schemas", async () => {
    const { app } = makeTestApp();
    const doc = (await request(app).get("/v1/openapi.json")).body as Doc;
    const patch = doc.paths["/v1/test/members/{memberId}"]?.["patch"] as Record<string, unknown>;
    expect(patch["parameters"]).toEqual([
      { name: "memberId", in: "path", required: true, schema: { type: "string", minLength: 1 } },
    ]);
    const body = (
      patch["requestBody"] as { content: Record<string, { schema: Record<string, unknown> }> }
    ).content["application/json"]?.schema;
    expect(body).toMatchObject({
      type: "object",
      properties: { role: { enum: ["admin", "program_manager", "finance", "viewer"] } },
      required: ["role"],
      additionalProperties: false,
    });
    const list = doc.paths["/v1/test/members"]?.["get"] as Record<string, unknown>;
    expect(list["parameters"]).toEqual([
      expect.objectContaining({ name: "page", in: "query", required: false }),
    ]);
    const health = doc.paths["/v1/health"]?.["get"] as { responses: Record<string, unknown> };
    expect(health.responses["200"]).toMatchObject({
      content: { "application/json": { schema: { properties: { status: { const: "ok" } } } } },
    });
    expect(
      (doc.paths["/v1/test/public-change"]?.["post"] as { responses: Record<string, unknown> })
        .responses["201"],
    ).toBeDefined();
  });

  it("documents the error responses with the shared Error schema", () => {
    const doc = buildOpenApi([...appRoutes, ...testRoutes]) as unknown as Doc;
    const org = doc.paths["/v1/test/members"]?.["get"] as {
      responses: Record<string, { content: Record<string, { schema: unknown }> }>;
    };
    for (const status of ["400", "401", "403", "404", "500"]) {
      expect(org.responses[status]?.content["application/json"]?.schema, status).toEqual({
        $ref: "#/components/schemas/Error",
      });
    }
    expect(doc.components.schemas["Error"]).toMatchObject({ type: "object", required: ["error"] });
    const route = testRoutes.find((r) => r.auth === "org");
    expect(route && errorStatuses(route)).toEqual([400, 401, 403, 404, 500]);
  });

  it("converts only :name parameters", () => {
    expect(openApiPath("/v1/orgs/:orgId/members/:memberId")).toBe(
      "/v1/orgs/{orgId}/members/{memberId}",
    );
  });
});
