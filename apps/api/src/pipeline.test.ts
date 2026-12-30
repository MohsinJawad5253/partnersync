import { ACTIONS, ROLES, can, type Role } from "@partnersync/domain";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { needsOriginCheck, parseOrganizationHeader } from "./pipeline.js";
import { createRateLimiter } from "./rate-limit.js";
import { defineRoute } from "./routes/declare.js";
import { ORG_A, ORG_B, ORIGIN, fakeMemberships, makeTestApp } from "./test-support/app.js";

const MEMBERS = "/v1/test/members";

function world() {
  const memberships = fakeMemberships([
    ["ann", ORG_A, "admin"],
    ["pat", ORG_A, "program_manager"],
    ["fin", ORG_A, "finance"],
    ["vic", ORG_A, "viewer"],
    ["bob", ORG_B, "admin"], // an admin, but of the other organisation
  ]);
  return { ...makeTestApp({ memberships }), memberships };
}

describe("organisation route pipeline (ADR 0025 steps 1 to 5)", () => {
  it("401 without a session, before looking at the header", async () => {
    const { app, memberships } = world();
    const res = await request(app).get(MEMBERS).set("X-Organization-Id", ORG_A);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthenticated");
    expect(memberships.calls).toEqual([]);
  });

  it("400 for a session without the organisation header", async () => {
    const { app, memberships } = world();
    const res = await request(app).get(MEMBERS).set("x-test-user", "ann");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_organization_header");
    expect(memberships.calls).toEqual([]);
  });

  it.each([
    ["not a UUID", "not-a-uuid"],
    ["an empty value", " "],
    ["two ids", `${ORG_A}, ${ORG_B}`],
    ["a path-like value", `${ORG_A}/../x`],
    ["a UUID with a suffix", `${ORG_A}0`],
  ])("400 for a malformed organisation header: %s", async (_label, value) => {
    const { app, memberships } = world();
    const res = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", value);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_organization_header");
    expect(memberships.calls).toEqual([]);
  });

  it("404 for a non-member, for an organisation the person is not in, and for an unknown organisation: the same answer", async () => {
    const { app } = world();
    const stranger = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "zed")
      .set("X-Organization-Id", ORG_A);
    const wrongOrg = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "bob")
      .set("X-Organization-Id", ORG_A);
    const unknownOrg = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", "33333333-3333-4333-8333-333333333333");
    for (const res of [stranger, wrongOrg, unknownOrg]) {
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: "not_found", message: "Not found" });
    }
    // Even the human text matches the answer for an unknown route.
    const unknownRoute = await request(app).get("/v1/not-a-route");
    expect(unknownRoute.body.error.message).toBe(stranger.body.error.message);
  });

  it.each(["program_manager", "finance", "viewer"] as const)(
    "403 for a %s on an admin-only action",
    async (role) => {
      const { app } = world();
      const user = { program_manager: "pat", finance: "fin", viewer: "vic" }[role];
      const res = await request(app)
        .get(MEMBERS)
        .set("x-test-user", user)
        .set("X-Organization-Id", ORG_A);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
    },
  );

  it("200 for an admin; the context carries the actor, the organisation and the role", async () => {
    const { app } = world();
    const res = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ actorUserId: "ann", organizationId: ORG_A, role: "admin" });
  });

  it("accepts the header in any letter case and returns the id in lower case", async () => {
    const { app } = world();
    const res = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("x-organization-id", ORG_A.toUpperCase());
    expect(res.status).toBe(200);
    expect(res.body.organizationId).toBe(ORG_A);
  });

  it("agrees with the permission matrix for all four roles on a route open to everyone", async () => {
    const { app } = world();
    expect(ROLES.every((role) => can(role, "org.view"))).toBe(true);
    for (const user of ["ann", "pat", "fin", "vic"]) {
      const res = await request(app)
        .get("/v1/test/org-view")
        .set("x-test-user", user)
        .set("X-Organization-Id", ORG_A);
      expect(res.status).toBe(200);
    }
    expect(ACTIONS).toContain("member.list");
  });

  it("looks the membership up on every request: a role change takes effect on the next request", async () => {
    const { app, memberships } = world();
    const get = () =>
      request(app).get(MEMBERS).set("x-test-user", "pat").set("X-Organization-Id", ORG_A);
    expect((await get()).status).toBe(403); // program_manager
    memberships.set("pat", ORG_A, "admin");
    expect((await get()).status).toBe(200); // promoted: seen at once
    memberships.set("pat", ORG_A, "viewer");
    expect((await get()).status).toBe(403); // demoted: seen at once
    memberships.set("pat", ORG_A, null);
    expect((await get()).status).toBe(404); // removed: access lost on the next request
    expect(memberships.calls.filter(([u]) => u === "pat")).toHaveLength(4);
  });

  it("takes the organisation from the header only: body, query and path values are not used", async () => {
    const { app } = world();
    // A body that names another organisation or actor is refused by the strict schema (400) after authorisation.
    const smuggled = await request(app)
      .patch("/v1/test/members/m1")
      .set("Origin", ORIGIN)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A)
      .send({ role: "viewer", organizationId: ORG_B, actorUserId: "bob" });
    expect(smuggled.status).toBe(400);
    const ok = await request(app)
      .patch("/v1/test/members/m1")
      .set("Origin", ORIGIN)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A)
      .query({ organizationId: ORG_B, actorUserId: "bob" })
      .send({ role: "viewer" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ actorUserId: "ann", organizationId: ORG_A });
  });

  it("authorises before validating: a non-member gets 404 and a member without permission 403, whatever the body", async () => {
    const { app } = world();
    const send = (user: string) =>
      request(app)
        .patch("/v1/test/members/m1")
        .set("Origin", ORIGIN)
        .set("x-test-user", user)
        .set("X-Organization-Id", ORG_A)
        .send({ nonsense: 1 });
    expect((await send("zed")).status).toBe(404);
    expect((await send("vic")).status).toBe(403);
    expect((await send("ann")).status).toBe(400);
  });

  it("validates params, query and body after authorisation", async () => {
    const { app } = world();
    const asAdmin = (path: string) =>
      request(app).get(path).set("x-test-user", "ann").set("X-Organization-Id", ORG_A);
    expect((await asAdmin(`${MEMBERS}?page=2`)).status).toBe(200);
    expect((await asAdmin(`${MEMBERS}?page=zero`)).status).toBe(400);
    expect((await asAdmin(`${MEMBERS}?unexpected=1`)).status).toBe(400);
    const badRole = await request(app)
      .patch("/v1/test/members/m1")
      .set("Origin", ORIGIN)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A)
      .send({ role: "owner" });
    expect(badRole.status).toBe(400);
  });

  it("fails closed (500) when the session resolver or the membership resolver throws", async () => {
    const boom = makeTestApp({
      sessionResolver: () => Promise.reject(new Error("session store down")),
    });
    expect((await request(boom.app).get(MEMBERS).set("X-Organization-Id", ORG_A)).status).toBe(500);
    const noLookup = makeTestApp({
      membershipResolver: () => Promise.reject(new Error("database down")),
    });
    const res = await request(noLookup.app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A);
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("database down");
  });

  it("session routes need a session and no header", async () => {
    const { app } = world();
    expect((await request(app).get("/v1/test/session")).status).toBe(401);
    const res = await request(app).get("/v1/test/session").set("x-test-user", "zed");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ actorUserId: "zed", via: "cookie" });
  });

  it("public routes need nothing", async () => {
    const { app, memberships } = world();
    expect((await request(app).get("/v1/test/public")).status).toBe(200);
    expect(memberships.calls).toEqual([]);
  });

  it("applies a route's rate limit before anything else, per client address", async () => {
    const limited = defineRoute({
      method: "get",
      path: "/v1/test/limited",
      summary: "Limited",
      auth: "session",
      rateLimit: createRateLimiter({ limit: 2, windowMs: 60_000 }),
      response: z.strictObject({ ok: z.literal(true) }),
      handler: () => ({ ok: true as const }),
    });
    const { app } = makeTestApp({ extraRoutes: [limited] });
    const hit = () => request(app).get("/v1/test/limited");
    expect((await hit().set("x-test-user", "ann")).status).toBe(200);
    expect((await hit().set("x-test-user", "ann")).status).toBe(200);
    const blocked = await hit(); // not even signed in: the limit comes first
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("rate_limited");
    expect(blocked.headers["retry-after"]).toBeDefined();
  });
});

describe("sliding cookie sessions (P1-06)", () => {
  const cookies = [
    "better-auth.session_token=new; Max-Age=604800; HttpOnly",
    "other=1; Max-Age=60",
  ];

  it("appends the Set-Cookie lines the session resolver returns, on session and org routes", async () => {
    const { app } = makeTestApp({
      memberships: fakeMemberships([["ann", ORG_A, "admin"]]),
      sessionResolver: async ({ headers }) =>
        typeof headers["x-test-user"] === "string"
          ? { userId: headers["x-test-user"], via: "bearer", setCookies: cookies }
          : null,
    });
    const session = await request(app).get("/v1/test/session").set("x-test-user", "ann");
    expect(session.get("Set-Cookie")).toEqual(cookies);
    const org = await request(app)
      .get(MEMBERS)
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A);
    expect(org.status).toBe(200);
    expect(org.get("Set-Cookie")).toEqual(cookies);
  });

  it("sends none when the resolver returns none, and none to a signed-out caller", async () => {
    const { app } = world();
    expect(
      (await request(app).get("/v1/test/session").set("x-test-user", "ann")).get("Set-Cookie"),
    ).toBeUndefined();
    expect((await request(app).get("/v1/test/session")).get("Set-Cookie")).toBeUndefined();
  });
});

describe("CSRF: cookie requests that change data need a trusted Origin", () => {
  const cookieChange = (app: ReturnType<typeof makeTestApp>["app"]) =>
    request(app).post("/v1/test/session").set("x-test-user", "ann").send({ name: "x" });

  it("403 origin_not_allowed for a cookie session with no Origin, a wrong one, or `null`", async () => {
    const { app } = world();
    for (const origin of [
      undefined,
      "https://evil.example.test",
      "null",
      `${ORIGIN}/`,
      "https://app.example.test:8443",
      "http://app.example.test",
    ]) {
      const req = cookieChange(app);
      const res = await (origin === undefined ? req : req.set("Origin", origin));
      expect(res.status, `Origin ${String(origin)}`).toBe(403);
      expect(res.body.error.code).toBe("origin_not_allowed");
    }
  });

  it("allows a cookie session from a trusted origin", async () => {
    const { app } = world();
    const res = await cookieChange(app).set("Origin", ORIGIN);
    expect(res.status).toBe(200);
  });

  it("does not apply to reads, even with a hostile Origin", async () => {
    const { app } = world();
    const res = await request(app)
      .get("/v1/test/session")
      .set("x-test-user", "ann")
      .set("Origin", "https://evil.example.test");
    expect(res.status).toBe(200);
  });

  it("does not apply to bearer sessions, with or without an Origin", async () => {
    const { app } = world();
    const bearer = () =>
      request(app)
        .post("/v1/test/session")
        .set("x-test-user", "ann")
        .set("x-test-via", "bearer")
        .send({ name: "x" });
    expect((await bearer()).status).toBe(200);
    expect((await bearer().set("Origin", "https://evil.example.test")).status).toBe(200);
  });

  it("refuses before the membership lookup, so a forged request costs no database work", async () => {
    const { app, memberships } = world();
    const res = await request(app)
      .patch("/v1/test/members/m1")
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A)
      .send({ role: "viewer" });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("origin_not_allowed");
    expect(memberships.calls).toEqual([]);
    const withOrigin = await request(app)
      .patch("/v1/test/members/m1")
      .set("x-test-user", "ann")
      .set("X-Organization-Id", ORG_A)
      .set("Origin", ORIGIN)
      .send({ role: "viewer" });
    expect(withOrigin.status).toBe(200);
  });

  it("answers 401 to a signed-out request before it looks at the Origin", async () => {
    const { app } = world();
    const res = await request(app)
      .post("/v1/test/session")
      .set("Origin", "https://evil.example.test")
      .send({ name: "x" });
    expect(res.status).toBe(401);
  });

  it("public routes: checked only when the request carries a Cookie header", async () => {
    const { app } = world();
    const post = () => request(app).post("/v1/test/public-change").send({ name: "x" });
    expect((await post()).status).toBe(201); // no cookie: nothing a browser could be forging
    expect((await post().set("Origin", "https://evil.example.test")).status).toBe(201);
    const withCookie = await post().set("Cookie", "a=b");
    expect(withCookie.status).toBe(403);
    expect(withCookie.body.error.code).toBe("origin_not_allowed");
    expect(
      (await post().set("Cookie", "a=b").set("Origin", "https://evil.example.test")).status,
    ).toBe(403);
    expect((await post().set("Cookie", "a=b").set("Origin", ORIGIN)).status).toBe(201);
    // DELETE is a changing method too
    const del = (cookie: boolean) => {
      const r = request(app).delete("/v1/test/boom/x");
      return cookie ? r.set("Cookie", "a=b") : r;
    };
    expect((await del(true)).status).toBe(403);
    expect((await del(false)).status).toBe(500); // reaches the handler, which throws
  });

  it("with no trusted origins configured, every cookie change is refused", async () => {
    const { app } = makeTestApp({ env: { TRUSTED_ORIGINS: undefined } });
    const res = await cookieChange(app).set("Origin", ORIGIN);
    expect(res.status).toBe(403);
  });

  it("needsOriginCheck covers the changing methods only", () => {
    const cookie = { userId: "u", via: "cookie" as const };
    const bearer = { userId: "u", via: "bearer" as const };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(needsOriginCheck(method, cookie, {})).toBe(true);
      expect(needsOriginCheck(method, bearer, {})).toBe(false);
      expect(needsOriginCheck(method, null, {})).toBe(false);
      expect(needsOriginCheck(method, null, { cookie: "a=b" })).toBe(true);
    }
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(needsOriginCheck(method, cookie, { cookie: "a=b" })).toBe(false);
    }
  });
});

describe("route declarations", () => {
  const response = z.strictObject({ ok: z.literal(true) });
  const handler = () => ({ ok: true as const });

  it("refuses an org route without a permission, and a permission on other routes", () => {
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x",
        summary: "x",
        auth: "org",
        response,
        handler,
      } as never),
    ).toThrow(/permission/);
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x",
        summary: "x",
        auth: "org",
        permission: "not.an.action",
        response,
        handler,
      } as never),
    ).toThrow(/permission/);
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x",
        summary: "x",
        auth: "public",
        permission: "org.view",
        response,
        handler,
      } as never),
    ).toThrow(/only an org route/);
  });

  it("does not compile an org route without a permission, or a public route with one", () => {
    const noPermission = () =>
      // @ts-expect-error org routes must declare a permission
      defineRoute({ method: "get", path: "/v1/x", summary: "x", auth: "org", response, handler });
    const extraPermission = () =>
      defineRoute({
        method: "get",
        path: "/v1/x",
        summary: "x",
        auth: "session",
        // @ts-expect-error only org routes declare a permission
        permission: "org.view",
        response,
        handler,
      });
    expect(noPermission).toThrow();
    expect(extraPermission).toThrow();
  });

  it.each([
    ["organizationId", "body"],
    ["organization_id", "body"],
    ["actorUserId", "body"],
    ["actor_user_id", "body"],
    ["orgId", "query"],
    ["created_by_user_id", "body"],
    ["organizationId", "params"],
  ] as const)("refuses an input field named %s in the %s", (name, where) => {
    const shape = z.strictObject({ [name]: z.string() });
    const base = {
      method: "post" as const,
      path: where === "params" ? `/v1/x/:${name}` : "/v1/x",
      summary: "x",
      auth: "session" as const,
      response,
      handler,
    };
    expect(() => defineRoute({ ...base, [where]: shape })).toThrow(/must not accept/);
  });

  it("allows a target id in the path and a role to assign in the body", () => {
    expect(() =>
      defineRoute({
        method: "patch",
        path: "/v1/x/:membershipId",
        summary: "x",
        auth: "org",
        permission: "member.change_role",
        params: z.strictObject({ membershipId: z.string() }),
        body: z.strictObject({ role: z.enum(ROLES) }),
        response,
        handler,
      }),
    ).not.toThrow();
  });

  it("refuses wildcard and optional paths, and path parameters that the schema does not list", () => {
    for (const path of ["/v1/files/*splat", "/v1/a{/:b}", "/v1/a?", "v1/no-slash"]) {
      expect(() =>
        defineRoute({ method: "get", path, summary: "x", auth: "public", response, handler }),
      ).toThrow(/path/);
    }
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x/:id",
        summary: "x",
        auth: "public",
        response,
        handler,
      } as never),
    ).toThrow(/params/);
    expect(() =>
      defineRoute({
        method: "get",
        path: "/v1/x/:id",
        summary: "x",
        auth: "public",
        params: z.strictObject({ other: z.string() }),
        response,
        handler,
      } as never),
    ).toThrow(/params/);
  });

  it("refuses to mount the same method and path twice", () => {
    const dup = defineRoute({
      method: "get",
      path: "/v1/health",
      summary: "again",
      auth: "public",
      response,
      handler,
    });
    expect(() => makeTestApp({ extraRoutes: [dup] })).toThrow(/declared twice/);
  });

  it("types the context so that only the declared auth mode is available", () => {
    defineRoute({
      method: "get",
      path: "/v1/type-check/public",
      summary: "x",
      auth: "public",
      response,
      handler: (ctx) => {
        // @ts-expect-error a public route has no session
        void ctx.session;
        // @ts-expect-error a public route has no organisation context
        void ctx.org;
        return { ok: true as const };
      },
    });
    defineRoute({
      method: "get",
      path: "/v1/type-check/session",
      summary: "x",
      auth: "session",
      response,
      handler: (ctx) => {
        void ctx.session.userId;
        // @ts-expect-error a session route has no organisation context
        void ctx.org;
        return { ok: true as const };
      },
    });
    const role: Role = "viewer";
    expect(role).toBe("viewer");
  });

  it("parseOrganizationHeader normalises a valid id", () => {
    expect(parseOrganizationHeader(` ${ORG_A.toUpperCase()} `)).toBe(ORG_A);
  });
});
