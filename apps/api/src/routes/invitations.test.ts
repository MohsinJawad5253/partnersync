// The P1-08 routes without a database: declarations against the permission matrix, input schemas, the permission
// pipeline (fake sessions and memberships), headers, CSRF and the rate limits (including a forged X-Forwarded-For).
import {
  ERROR_STATUS,
  acceptInvitationResponseSchema,
  createInvitationBodySchema,
  invitationListQuerySchema,
  invitationTokenBodySchema,
} from "@partnersync/contracts";
import type { Db } from "@partnersync/db";
import { can, ROLES, type Role } from "@partnersync/domain";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { invitationStatus } from "../invitations/manage.js";
import { errorStatuses } from "../openapi.js";
import { newInvitationToken, hashInvitationToken, invitationExpiry } from "../invitations/token.js";
import { ORG_A, ORIGIN, fakeMemberships, makeTestApp } from "../test-support/app.js";
import { appRoutes } from "./index.js";

const declared = (method: string, path: string) =>
  appRoutes.find((r) => r.method === method && r.path === path);

/** A database that answers every statement with no rows: preview then says 404, which is enough for these tests. */
const emptyDb: Db = {
  query: () => Promise.resolve({ rows: [], rowCount: 0 }),
  transaction: () => Promise.reject(new Error("unexpected database use")),
  withOrg: () => Promise.reject(new Error("unexpected database use")),
  end: () => Promise.resolve(),
};

describe("invitation route declarations (P1-08)", () => {
  it.each([
    ["post", "/v1/invitations", "org", "member.invite", undefined],
    ["get", "/v1/invitations", "org", "invitation.list", undefined],
    ["post", "/v1/invitations/:invitationId/revoke", "org", "invitation.revoke", undefined],
    ["post", "/v1/invitations/preview", "public", undefined, "invitationPreview"],
    ["post", "/v1/invitations/accept", "session", undefined, "invitationAccept"],
  ] as const)(
    "%s %s is %s with permission %s and limit %s",
    (method, path, auth, permission, limit) => {
      const route = declared(method, path);
      expect(route?.auth).toBe(auth);
      expect(route?.permission).toBe(permission);
      expect(route?.rateLimit).toBe(limit);
    },
  );

  it("creating, listing and revoking are for the Admin only (the matrix)", () => {
    for (const action of ["member.invite", "invitation.list", "invitation.revoke"] as const) {
      expect(ROLES.filter((r) => can(r, action))).toEqual(["admin"]);
    }
  });

  it("no invitation route reads the organisation or the actor from the input", () => {
    for (const route of appRoutes.filter((r) => r.path.startsWith("/v1/invitations"))) {
      for (const schema of [route.params, route.query, route.body]) {
        const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape ?? {};
        expect(Object.keys(shape).map((k) => k.toLowerCase())).not.toEqual(
          expect.arrayContaining(["organizationid"]),
        );
      }
    }
  });

  it("the new error codes have the documented statuses", () => {
    expect(ERROR_STATUS.invitation_not_pending).toBe(409);
    expect(ERROR_STATUS.invitation_used).toBe(409);
    expect(ERROR_STATUS.already_member).toBe(409);
    expect(ERROR_STATUS.invitation_expired).toBe(410);
    expect(ERROR_STATUS.invitation_revoked).toBe(410);
    expect(ERROR_STATUS.invitation_email_mismatch).toBe(403);
  });
});

describe("invitation input schemas", () => {
  it("lower-cases and trims the email, and refuses anything that is not an address", () => {
    const parsed = createInvitationBodySchema.parse({
      email: "  Mixed.Case@Example.test ",
      role: "viewer",
    });
    expect(parsed.email).toBe("mixed.case@example.test");
    for (const email of [
      "",
      "a",
      "a@b",
      "no at.example.test",
      "a b@example.test",
      "x@y@z.test",
      "a@exa\nmple.test",
    ]) {
      expect(createInvitationBodySchema.safeParse({ email, role: "viewer" }).success, email).toBe(
        false,
      );
    }
    expect(
      createInvitationBodySchema.safeParse({
        email: `${"a".repeat(320)}@example.test`,
        role: "viewer",
      }).success,
    ).toBe(false);
  });

  it("takes one of the four roles and no other field (no organisation, no creator)", () => {
    for (const role of ROLES) {
      expect(createInvitationBodySchema.safeParse({ email: "a@example.test", role }).success).toBe(
        true,
      );
    }
    expect(
      createInvitationBodySchema.safeParse({ email: "a@example.test", role: "owner" }).success,
    ).toBe(false);
    expect(createInvitationBodySchema.safeParse({ email: "a@example.test" }).success).toBe(false);
    expect(
      createInvitationBodySchema.safeParse({
        email: "a@example.test",
        role: "viewer",
        organizationId: ORG_A,
      }).success,
    ).toBe(false);
    expect(
      createInvitationBodySchema.safeParse({
        email: "a@example.test",
        role: "viewer",
        createdByUserId: "x",
      }).success,
    ).toBe(false);
  });

  it("the list is bounded: default 50, at most 100", () => {
    expect(invitationListQuerySchema.parse({}).limit).toBe(50);
    expect(invitationListQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    for (const limit of ["0", "101", "-1", "x", "1.5"]) {
      expect(invitationListQuerySchema.safeParse({ limit }).success, limit).toBe(false);
    }
  });

  it("the token body is one non-empty string of at most 256 characters", () => {
    expect(invitationTokenBodySchema.safeParse({ token: newInvitationToken() }).success).toBe(true);
    for (const body of [
      {},
      { token: "" },
      { token: 5 },
      { token: "x".repeat(257) },
      { token: "a", extra: 1 },
    ]) {
      expect(invitationTokenBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("the accept response carries the organisation and role only", () => {
    expect(
      acceptInvitationResponseSchema.safeParse({ organizationId: ORG_A, role: "viewer" }).success,
    ).toBe(true);
    expect(
      acceptInvitationResponseSchema.safeParse({
        organizationId: ORG_A,
        role: "viewer",
        email: "a@example.test",
      }).success,
    ).toBe(false);
  });
});

describe("tokens and expiry", () => {
  it("a token is 43 URL-safe characters (256 bits), never repeats and hashes to 32 bytes", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => newInvitationToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
      expect(hashInvitationToken(token)).toHaveLength(32);
    }
    expect(hashInvitationToken("a").equals(hashInvitationToken("a"))).toBe(true);
    expect(hashInvitationToken("a").equals(hashInvitationToken("b"))).toBe(false);
  });

  it("expires 7 days after the injected clock, in UTC", () => {
    expect(invitationExpiry(new Date("2026-12-30T10:00:00.000Z")).toISOString()).toBe(
      "2027-01-06T10:00:00.000Z",
    );
    // Across a month and a year end, and a leap day.
    expect(invitationExpiry(new Date("2028-02-26T23:59:59.000Z")).toISOString()).toBe(
      "2028-03-04T23:59:59.000Z",
    );
  });

  it("the status is accepted, else revoked, else expired, else pending", () => {
    const now = new Date("2026-12-30T00:00:00.000Z");
    const later = new Date("2027-01-05T00:00:00.000Z");
    const earlier = new Date("2026-12-29T00:00:00.000Z");
    const row = (
      over: Partial<{ acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }>,
    ) => ({
      acceptedAt: null,
      revokedAt: null,
      expiresAt: later,
      ...over,
    });
    expect(invitationStatus(row({}), now)).toBe("pending");
    expect(invitationStatus(row({ expiresAt: earlier }), now)).toBe("expired");
    expect(invitationStatus(row({ expiresAt: now }), now)).toBe("expired");
    expect(invitationStatus(row({ revokedAt: earlier }), now)).toBe("revoked");
    expect(invitationStatus(row({ revokedAt: earlier, expiresAt: earlier }), now)).toBe("revoked");
    expect(
      invitationStatus(row({ acceptedAt: earlier, revokedAt: earlier, expiresAt: earlier }), now),
    ).toBe("accepted");
  });
});

describe("the pipeline in front of the invitation routes", () => {
  const roles: Role[] = ["admin", "program_manager", "finance", "viewer"];
  const member = (role: Role | null) => {
    const memberships = fakeMemberships(role === null ? [] : [["u1", ORG_A, role]]);
    return makeTestApp({ memberships, db: emptyDb });
  };

  it.each(roles.filter((r) => r !== "admin"))(
    "%s gets 403 on create, list and revoke, before any database work",
    async (role) => {
      const { app } = member(role);
      const as = (req: request.Test) =>
        req.set("x-test-user", "u1").set("x-test-via", "bearer").set("X-Organization-Id", ORG_A);
      const id = "33333333-3333-4333-8333-333333333333";
      expect(
        (
          await as(request(app).post("/v1/invitations")).send({
            email: "a@example.test",
            role: "viewer",
          })
        ).status,
      ).toBe(403);
      expect((await as(request(app).get("/v1/invitations"))).status).toBe(403);
      expect((await as(request(app).post(`/v1/invitations/${id}/revoke`))).status).toBe(403);
    },
  );

  it("a non-member gets 404 and a signed-out caller 401; a missing or malformed header is 400", async () => {
    const { app } = member(null);
    const id = "33333333-3333-4333-8333-333333333333";
    const body = { email: "a@example.test", role: "viewer" };
    expect(
      (
        await request(app)
          .post("/v1/invitations")
          .set("x-test-user", "u1")
          .set("x-test-via", "bearer")
          .set("X-Organization-Id", ORG_A)
          .send(body)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .get("/v1/invitations")
          .set("x-test-user", "u1")
          .set("X-Organization-Id", ORG_A)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/v1/invitations/${id}/revoke`)
          .set("x-test-user", "u1")
          .set("x-test-via", "bearer")
          .set("X-Organization-Id", ORG_A)
      ).status,
    ).toBe(404);
    expect((await request(app).post("/v1/invitations").send(body)).status).toBe(401);
    expect((await request(app).get("/v1/invitations")).status).toBe(401);
    expect((await request(app).post(`/v1/invitations/${id}/revoke`)).status).toBe(401);
    expect((await request(app).post("/v1/invitations/accept").send({ token: "x" })).status).toBe(
      401,
    );
    expect((await request(app).get("/v1/invitations").set("x-test-user", "u1")).status).toBe(400);
    expect(
      (
        await request(app)
          .get("/v1/invitations")
          .set("x-test-user", "u1")
          .set("X-Organization-Id", "not-a-uuid")
      ).status,
    ).toBe(400);
  });

  it("an Admin with a bad body, a bad id or an extra field gets 400", async () => {
    const { app } = member("admin");
    const as = (req: request.Test) =>
      req.set("x-test-user", "u1").set("x-test-via", "bearer").set("X-Organization-Id", ORG_A);
    expect(
      (await as(request(app).post("/v1/invitations")).send({ email: "nope", role: "viewer" }))
        .status,
    ).toBe(400);
    expect(
      (
        await as(request(app).post("/v1/invitations")).send({
          email: "a@example.test",
          role: "viewer",
          organizationId: ORG_A,
        })
      ).status,
    ).toBe(400);
    expect((await as(request(app).post("/v1/invitations/not-a-uuid/revoke"))).status).toBe(400);
    expect((await as(request(app).get("/v1/invitations?limit=101"))).status).toBe(400);
  });

  it("every response of preview (and its errors) is no-store and no-referrer, and an unknown token is the generic 404", async () => {
    const { app } = member(null);
    const ok = await request(app)
      .post("/v1/invitations/preview")
      .send({ token: newInvitationToken() });
    expect(ok.status).toBe(404);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    expect((ok.body as { error: { code: string } }).error.code).toBe("not_found");
    const bad = await request(app).post("/v1/invitations/preview").send({});
    expect(bad.status).toBe(400);
    expect(bad.headers["cache-control"]).toBe("no-store");
    expect(bad.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("the token is in the body only: a token in the URL is just an unknown route", async () => {
    const { app } = member(null);
    const token = newInvitationToken();
    expect((await request(app).get(`/v1/invitations/${token}`)).status).toBe(404);
    expect((await request(app).post(`/v1/invitations/preview?token=${token}`)).status).toBe(400);
  });

  it("accept on a cookie session needs a trusted Origin (CSRF); a bearer session does not", async () => {
    const { app } = member(null);
    const send = (extra: Record<string, string>) =>
      request(app)
        .post("/v1/invitations/accept")
        .set("x-test-user", "u1")
        .set(extra)
        .send({ token: "x" });
    const refused = await send({ Origin: "https://evil.example.test" });
    expect(refused.status).toBe(403);
    expect((refused.body as { error: { code: string } }).error.code).toBe("origin_not_allowed");
    expect((await send({})).status).toBe(403); // no Origin at all
    // Allowed origin: the request goes on to the database, which is not available here (fake db): not a 403.
    expect((await send({ Origin: ORIGIN })).status).not.toBe(403);
    expect((await send({ "x-test-via": "bearer" })).status).not.toBe(403);
  });
});

describe("rate limits on preview and accept", () => {
  const limited = (env: Record<string, string> = {}) =>
    makeTestApp({
      env,
      db: emptyDb,
      routeLimits: {
        invitationPreview: { limit: 3, windowMs: 60_000 },
        invitationAccept: { limit: 2, windowMs: 60_000 },
      },
    });

  it("preview: the fourth request from one address is 429 in the contract shape with Retry-After", async () => {
    const { app } = limited();
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await request(app)
        .post("/v1/invitations/preview")
        .send({ token: newInvitationToken() });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([404, 404, 404, 429]);
    expect(last?.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
    expect(last?.headers["cache-control"]).toBe("no-store");
    expect((last?.body as { error: { code: string; requestId: string } }).error.code).toBe(
      "rate_limited",
    );
  });

  it("accept: limited before the session is even read (a signed-out flood is counted too)", async () => {
    const { app } = limited();
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(
        (await request(app).post("/v1/invitations/accept").send({ token: "x" })).status,
      );
    }
    expect(statuses).toEqual([401, 401, 429]);
  });

  it("a forged X-Forwarded-For does not get a fresh allowance while trust proxy is off", async () => {
    const { app } = limited();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (
          await request(app)
            .post("/v1/invitations/preview")
            .set("X-Forwarded-For", `198.51.100.${i + 1}`)
            .send({ token: newInvitationToken() })
        ).status,
      );
    }
    expect(statuses).toEqual([404, 404, 404, 429, 429]);
  });

  it("with trust proxy 1 the address the proxy appended is the key, and a forged left part changes nothing", async () => {
    const { app } = limited({ TRUST_PROXY: "1" });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      // The proxy appends the real client address on the right; the client can only forge what is to its left.
      statuses.push(
        (
          await request(app)
            .post("/v1/invitations/preview")
            .set("X-Forwarded-For", `203.0.113.${i + 1}, 198.51.100.9`)
            .send({ token: newInvitationToken() })
        ).status,
      );
    }
    expect(statuses).toEqual([404, 404, 404, 429, 429]);
    // A different real client (as the proxy reports it) has its own allowance.
    const other = await request(app)
      .post("/v1/invitations/preview")
      .set("X-Forwarded-For", "203.0.113.1, 198.51.100.10")
      .send({ token: newInvitationToken() });
    expect(other.status).toBe(404);
  });

  it("each application has its own counters (nothing is shared at module level)", async () => {
    const first = limited().app;
    for (let i = 0; i < 4; i++)
      await request(first).post("/v1/invitations/preview").send({ token: "x" });
    const second = limited().app;
    expect(
      (await request(second).post("/v1/invitations/preview").send({ token: "x" })).status,
    ).toBe(404);
  });
});

describe("tokens never reach the log or an error response", () => {
  const token = newInvitationToken();
  const email = "private.person@example.test";

  it("not from the body of preview and accept, and not from a database error that quotes them", async () => {
    // A database that fails with a message holding the token, the hash's hex and an email: the worst case.
    const quoting: Db = {
      query: (_text, values) =>
        Promise.reject(
          new Error(
            `could not run for ${token} ${email} ${JSON.stringify(values)} postgres://app:hunter2pass@db.example.test/x`,
          ),
        ),
      transaction: () => Promise.reject(new Error("unexpected database use")),
      withOrg: () => Promise.reject(new Error(`withOrg failed for ${token} ${email}`)),
      end: () => Promise.resolve(),
    };
    const { app, rawLog } = makeTestApp({
      db: quoting,
      memberships: fakeMemberships([["u1", ORG_A, "admin"]]),
    });
    const bearer = { "x-test-user": "u1", "x-test-via": "bearer" };
    const responses = [
      await request(app).post("/v1/invitations/preview").send({ token }),
      await request(app).post("/v1/invitations/accept").set(bearer).send({ token }),
      await request(app)
        .post("/v1/invitations")
        .set(bearer)
        .set("X-Organization-Id", ORG_A)
        .send({ email, role: "viewer" }),
      await request(app)
        .post("/v1/invitations/preview")
        .set("Authorization", `Bearer ${token}`)
        .set("Cookie", `session=${token}`)
        .send({ token }),
    ];
    expect(responses.map((r) => r.status)).toEqual([500, 500, 500, 403]);
    const everything = [rawLog(), ...responses.map((r) => r.text + JSON.stringify(r.headers))].join(
      "\n",
    );
    for (const secret of [
      token,
      email,
      "private.person",
      "hunter2pass",
      hashInvitationToken(token).toString("hex"),
    ]) {
      expect(everything).not.toContain(secret);
    }
    expect(rawLog()).toContain("/v1/invitations/preview");
    expect(rawLog()).toContain("unhandled_error");
  });
});

describe("the OpenAPI document lists what the invitation routes can answer", () => {
  it("accept names its conflicts and gone statuses, and both public routes name the rate limit", () => {
    const accept = declared("post", "/v1/invitations/accept");
    const previewRoute = declared("post", "/v1/invitations/preview");
    const revoke = declared("post", "/v1/invitations/:invitationId/revoke");
    expect(accept && errorStatuses(accept)).toEqual(
      expect.arrayContaining([400, 401, 403, 404, 409, 410, 413, 429, 500]),
    );
    expect(previewRoute && errorStatuses(previewRoute)).toEqual(
      expect.arrayContaining([400, 404, 413, 429, 500]),
    );
    expect(revoke && errorStatuses(revoke)).toEqual(expect.arrayContaining([403, 404, 409]));
  });
});
