// The P1-09 routes without a database: declarations against the permission matrix, the permission pipeline (fake sessions
// and memberships), input checks that happen before any lookup, headers and the rate limits (including a forged
// X-Forwarded-For). The behaviour against a real database and the real Better Auth is in reset-links/reset-links.db.test.ts.
import {
  ERROR_STATUS,
  createResetLinkResponseSchema,
  useResetLinkBodySchema,
} from "@partnersync/contracts";
import { can, ROLES } from "@partnersync/domain";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorStatuses } from "../openapi.js";
import { ORG_A, ORIGIN, fakeMemberships, makeTestApp } from "../test-support/app.js";
import { appRoutes } from "./index.js";

const declared = (method: string, path: string) =>
  appRoutes.find((r) => r.method === method && r.path === path);

const CREATE = "/v1/members/target-user/reset-links";
const GOOD_SHAPE = `${ORG_A}.${ORG_A}.AbCdEfGhIjKlMnOpQrStUvWx`;

describe("reset-link route declarations (P1-09)", () => {
  it.each([
    ["post", "/v1/members/:userId/reset-links", "org", "reset_link.create", "resetLinkCreate"],
    ["post", "/v1/reset-links/use", "public", undefined, "resetLinkUse"],
  ] as const)(
    "%s %s is %s with permission %s and limit %s",
    (method, path, auth, permission, limit) => {
      const route = declared(method, path);
      expect(route?.auth).toBe(auth);
      expect(route?.permission).toBe(permission);
      expect(route?.rateLimit).toBe(limit);
    },
  );

  it("creating a link is for the Admin only (the matrix)", () => {
    expect(ROLES.filter((r) => can(r, "reset_link.create"))).toEqual(["admin"]);
  });

  it("the use route has no session, no header and no organisation or actor in its input", () => {
    const route = declared("post", "/v1/reset-links/use");
    const shape = (route?.body as { shape?: Record<string, unknown> } | undefined)?.shape ?? {};
    expect(Object.keys(shape).sort()).toEqual(["newPassword", "token"]);
    const create = declared("post", "/v1/members/:userId/reset-links");
    expect(create?.body).toBeUndefined();
  });

  it("the codes are in the contract with the statuses the brief gives them", () => {
    expect(ERROR_STATUS.reset_not_allowed).toBe(409);
    expect(ERROR_STATUS.reset_link_invalid).toBe(400);
    const create = declared("post", "/v1/members/:userId/reset-links");
    expect(create === undefined ? [] : errorStatuses(create)).toContain(409);
  });

  it("the input schemas are strict", () => {
    expect(useResetLinkBodySchema.safeParse({ token: "x", newPassword: "y" }).success).toBe(true);
    expect(
      useResetLinkBodySchema.safeParse({ token: "x", newPassword: "y", extra: 1 }).success,
    ).toBe(false);
    expect(useResetLinkBodySchema.safeParse({ token: "", newPassword: "y" }).success).toBe(false);
    expect(useResetLinkBodySchema.safeParse({ token: "x" }).success).toBe(false);
    expect(
      createResetLinkResponseSchema.safeParse({
        id: ORG_A,
        token: "t",
        expiresAt: "x",
        email: "a@b.test",
      }).success,
    ).toBe(false);
  });
});

describe("create: the pipeline runs before anything else", () => {
  const post = (app: Parameters<typeof request>[0], user: string | null, org: string | null) => {
    const req = request(app).post(CREATE).set("Origin", ORIGIN);
    if (user !== null) req.set("x-test-user", user);
    if (org !== null) req.set("X-Organization-Id", org);
    return req.send();
  };

  it("a signed-out caller gets 401, a missing or malformed header 400, a non-member 404", async () => {
    const memberships = fakeMemberships([["admin1", ORG_A, "admin"]]);
    const { app } = makeTestApp({ memberships });
    expect((await post(app, null, ORG_A)).status).toBe(401);
    expect((await post(app, "admin1", null)).status).toBe(400);
    expect((await post(app, "admin1", "not-a-uuid")).status).toBe(400);
    expect((await post(app, "stranger", ORG_A)).status).toBe(404);
  });

  it.each(["program_manager", "finance", "viewer"] as const)("a %s gets 403", async (role) => {
    const memberships = fakeMemberships([["u1", ORG_A, role]]);
    const { app } = makeTestApp({ memberships });
    const res = await post(app, "u1", ORG_A);
    expect(res.status).toBe(403);
    expect((res.body as { error: { code: string } }).error.code).toBe("forbidden");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("asks for the membership on every request (no cache) and refuses a cookie session without a trusted Origin", async () => {
    const memberships = fakeMemberships([["u1", ORG_A, "viewer"]]);
    const { app } = makeTestApp({ memberships });
    await post(app, "u1", ORG_A);
    await post(app, "u1", ORG_A);
    expect(memberships.calls).toHaveLength(2);
    const noOrigin = await request(app)
      .post(CREATE)
      .set("x-test-user", "u1")
      .set("X-Organization-Id", ORG_A);
    expect(noOrigin.status).toBe(403);
    expect((noOrigin.body as { error: { code: string } }).error.code).toBe("origin_not_allowed");
  });
});

describe("use: input is checked, and every bad token is the same generic failure", () => {
  const use = (app: Parameters<typeof request>[0], body: unknown) =>
    request(app)
      .post("/v1/reset-links/use")
      .send(body as object);

  it.each([
    ["garbage", "garbage"],
    ["two parts", `${ORG_A}.${ORG_A}`],
    ["wrong secret shape", `${ORG_A}.${ORG_A}.short`],
    ["sql", "' or 1=1 --"],
  ])(
    "a %s token is 400 reset_link_invalid with one message, before any database use",
    async (_n, token) => {
      const { app } = makeTestApp(); // the database fails the test if it is touched
      const res = await use(app, { token, newPassword: "a-long-enough-password-1" });
      expect(res.status).toBe(400);
      const error = (res.body as { error: { code: string; message: string } }).error;
      expect(error.code).toBe("reset_link_invalid");
      expect(error.message).toBe("This reset link is not valid");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.text).not.toContain(token);
    },
  );

  it("a body that is not the schema is validation_failed and echoes nothing", async () => {
    const { app } = makeTestApp();
    for (const body of [
      {},
      { token: GOOD_SHAPE },
      { newPassword: "x" },
      { token: 5, newPassword: "x" },
    ]) {
      const res = await use(app, body);
      expect(res.status).toBe(400);
      expect((res.body as { error: { code: string } }).error.code).toBe("validation_failed");
    }
  });

  it("is public: no session is asked for, and a cookie without a trusted Origin is refused (CSRF)", async () => {
    const { app } = makeTestApp();
    const withCookie = await request(app)
      .post("/v1/reset-links/use")
      .set("Cookie", "some=cookie")
      .send({ token: "x", newPassword: "y" });
    expect(withCookie.status).toBe(403);
    expect((withCookie.body as { error: { code: string } }).error.code).toBe("origin_not_allowed");
  });
});

describe("rate limits", () => {
  const limited = (env: Record<string, string> = {}) =>
    makeTestApp({
      env,
      routeLimits: {
        resetLinkCreate: { limit: 2, windowMs: 60_000 },
        resetLinkUse: { limit: 3, windowMs: 60_000 },
      },
    });

  it("use: the fourth request from one address is 429 with Retry-After, and a forged X-Forwarded-For changes nothing", async () => {
    const { app } = limited();
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 5; i++) {
      last = await request(app)
        .post("/v1/reset-links/use")
        .set("X-Forwarded-For", `198.51.100.${i + 1}`)
        .send({ token: "garbage", newPassword: "x" });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([400, 400, 400, 429, 429]);
    expect(last?.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
    expect(last?.headers["cache-control"]).toBe("no-store");
    expect((last?.body as { error: { code: string } }).error.code).toBe("rate_limited");
  });

  it("create: limited before the session is read (a signed-out flood is counted too)", async () => {
    const { app } = limited();
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await request(app).post(CREATE).send()).status);
    expect(statuses).toEqual([401, 401, 429]);
  });
});
