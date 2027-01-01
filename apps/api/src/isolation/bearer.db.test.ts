// P1-11, bearer tokens on the ORGANISATION routes (the ones that carry tenant data): issue, extend, expire and revoke,
// directly and through the PgBouncer twin. Run with `pnpm test:db`.
//
// Already proven elsewhere, NOT repeated here (auth/auth.http.db.test.ts, on the declared test route /v1/test/session):
//   - the signed token authenticates and the raw database value, a bad signature, garbage and an empty token are 401
//     ("the signed token authenticates a declared route as bearer; the raw database value is refused");
//   - a bearer header with an invalid token is not rescued by a valid cookie;
//   - sign-out revokes one session at once and a second sign-out is harmless;
//   - a session deleted from the database is refused on the next request; an expired session is refused;
//   - a session older than a day slides to 7 days again (cookie and bearer), one used within the day is left alone;
//   - a password change ends every session of the person, the current one too, with a bearer token or a cookie.
// What this file adds: the same facts on the routes that return organisation data (so a revoked, expired or foreign token
// gets 401 or 404 there and no data), the exact edges of the sliding window, that an expired session is never revived, that
// every kind of dead token gets the SAME 401, that a token cannot be turned into another person's, and that the
// membership check still runs on every request after an extension.
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createHarness,
  OTHER_PASSWORD,
  signIn,
  signUp,
  type Harness,
  type SignedUp,
} from "../test-support/auth-harness.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("bearer tokens on organisation routes, database %s", (_label, pooled) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ pooled });
  });
  afterAll(async () => {
    await h?.dispose();
  });

  const get = (path: string, bearer: string | null, org: string | null = null) => {
    const r = request(h.app).get(path);
    if (bearer !== null) r.set("Authorization", `Bearer ${bearer}`);
    if (org !== null) r.set(ORGANIZATION_HEADER, org);
    return r;
  };
  const orgFor = async (admin: SignedUp, name = "Bearer Org"): Promise<string> =>
    (
      await h.fx.admin<{ id: string }>("select ps_identity.create_organization($1, $2) as id", [
        admin.userId,
        name,
      ])
    ).rows[0]?.id ?? "";
  const sessionRows = async (userId: string) =>
    (
      await h.fx.admin<{ expiresAt: Date; token: string }>(
        'select "expiresAt", token from ps_auth.session where "userId" = $1 order by "createdAt"',
        [userId],
      )
    ).rows;
  const errorOf = (res: { body: unknown }) => {
    const error = (res.body as { error?: { code?: string; message?: string } }).error;
    return { code: error?.code, message: error?.message };
  };
  /** Both organisation routes and the session route, as one probe: the statuses in order. */
  const statuses = async (bearer: string | null, org: string) => [
    (await get("/v1/organization", bearer, org)).status,
    (await get("/v1/members", bearer, org)).status,
    (await get("/v1/me", bearer)).status,
  ];

  describe("issue", () => {
    it("a sign-in issues a second, independent token; both reach the organisation, neither reaches another one", async () => {
      const a = await signUp(h);
      const outsider = await signUp(h);
      const org = await orgFor(a);
      const otherOrg = await orgFor(outsider, "Other Org");
      const second = await signIn(h, a.email);
      expect(second.status).toBe(200);
      expect(second.bearer).not.toBe(a.bearer);
      expect(second.bearer.startsWith(`${second.rawToken}.`)).toBe(true); // `<raw token>.<signature>`
      expect(await sessionRows(a.userId)).toHaveLength(2);
      for (const bearer of [a.bearer, second.bearer]) {
        const res = await get("/v1/organization", bearer, org);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ organization: { id: org }, role: "admin" });
        // A valid token is not a key to an organisation the person is not in: 404, the same as an unknown one.
        const foreign = await get("/v1/members", bearer, otherOrg);
        expect(foreign.status).toBe(404);
        expect(errorOf(foreign)).toEqual({ code: "not_found", message: "Not found" });
      }
    });

    it("a token with no signature, a swapped signature and a token of another person never authenticate on an organisation route", async () => {
      const a = await signUp(h);
      const b = await signUp(h);
      const org = await orgFor(a);
      const signatureOfB = b.bearer.slice(b.bearer.indexOf(".") + 1);
      const attempts = [
        a.rawToken, // what a database read would give
        `${a.rawToken}.`,
        `${a.rawToken}.${signatureOfB}`, // the signature of another person's session
        `${b.rawToken}.${a.bearer.slice(a.bearer.indexOf(".") + 1)}`,
        a.bearer.slice(0, -2),
        `${a.bearer}x`,
        "",
        "garbage",
      ];
      for (const bearer of attempts) {
        const res = await get("/v1/organization", bearer, org);
        expect(res.status, bearer.slice(0, 6)).toBe(401);
        expect(errorOf(res)).toEqual({
          code: "unauthenticated",
          message: "Authentication is required",
        });
      }
      expect((await get("/v1/organization", a.bearer, org)).status).toBe(200);
    });
  });

  describe("extend", () => {
    it("a session that is past the update age moves forward on an organisation route, and a used-again session within the day does not", async () => {
      const a = await signUp(h);
      const org = await orgFor(a);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() + interval '2 days' where "userId" = $1`,
        [a.userId],
      );
      const [before] = await sessionRows(a.userId);
      const res = await get("/v1/organization", a.bearer, org);
      expect(res.status).toBe(200);
      expect(res.get("Set-Cookie")).toBeUndefined(); // a bearer client has no cookie to slide
      const [after] = await sessionRows(a.userId);
      expect(after?.expiresAt.getTime()).toBeGreaterThan(before?.expiresAt.getTime() ?? Infinity);
      expect(Math.abs((after?.expiresAt.getTime() ?? 0) - (Date.now() + 7 * DAY_MS))).toBeLessThan(
        5 * 60_000,
      );
      // The very next request is within the day: left alone.
      await get("/v1/organization", a.bearer, org);
      const [again] = await sessionRows(a.userId);
      expect(again?.expiresAt.getTime()).toBe(after?.expiresAt.getTime());
      expect(a.rawToken).toBe(again?.token); // the same session, the same token: the expiry moved, nothing was reissued
    });

    it("the edge of the window: 5 days 23 hours left is extended, 6 days 1 hour left is not", async () => {
      const a = await signUp(h);
      const org = await orgFor(a);
      const setLeft = (interval: string) =>
        h.fx.admin(
          `update ps_auth.session set "expiresAt" = now() + $2::interval where "userId" = $1`,
          [a.userId, interval],
        );

      await setLeft("6 days 1 hour");
      const [fresh] = await sessionRows(a.userId);
      expect((await get("/v1/organization", a.bearer, org)).status).toBe(200);
      expect((await sessionRows(a.userId))[0]?.expiresAt.getTime()).toBe(
        fresh?.expiresAt.getTime(),
      );

      await setLeft("5 days 23 hours");
      const [stale] = await sessionRows(a.userId);
      expect((await get("/v1/organization", a.bearer, org)).status).toBe(200);
      const [moved] = await sessionRows(a.userId);
      expect(moved?.expiresAt.getTime()).toBeGreaterThan(
        (stale?.expiresAt.getTime() ?? Infinity) + 12 * 60 * 60 * 1000,
      );
    });

    it("extending a session does not extend the person's rights: a removed member still gets 404 and keeps a working session", async () => {
      const admin = await signUp(h);
      const member = await signUp(h);
      const org = await orgFor(admin);
      await h.fx.admin(
        "insert into ps_app.memberships (organization_id, user_id, role) values ($1, $2, 'viewer')",
        [org, member.userId],
      );
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() + interval '2 days' where "userId" = $1`,
        [member.userId],
      );
      expect((await get("/v1/organization", member.bearer, org)).status).toBe(200); // and the session slides
      await h.fx.admin(
        "delete from ps_app.memberships where organization_id = $1 and user_id = $2",
        [org, member.userId],
      );
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() + interval '2 days' where "userId" = $1`,
        [member.userId],
      );
      expect((await get("/v1/organization", member.bearer, org)).status).toBe(404); // extended again, still no access
      expect((await get("/v1/me", member.bearer)).status).toBe(200);
      expect((await sessionRows(member.userId))[0]?.expiresAt.getTime()).toBeGreaterThan(
        Date.now() + 6 * DAY_MS,
      );
    });
  });

  describe("expire", () => {
    it("an expired session is 401 on every kind of route, and is not revived by being used", async () => {
      const a = await signUp(h);
      const org = await orgFor(a);
      expect(await statuses(a.bearer, org)).toEqual([200, 200, 200]);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() - interval '1 second' where "userId" = $1`,
        [a.userId],
      );
      const [expired] = await sessionRows(a.userId);
      expect(await statuses(a.bearer, org)).toEqual([401, 401, 401]);
      // Using it did not move the expiry forward: an expired session is never extended. (Better Auth deletes the row of
      // an expired session when it meets it, so the row is gone or still in the past; observed 2026-12-30.)
      const [afterUse] = await sessionRows(a.userId);
      expect(afterUse?.expiresAt.getTime() ?? 0).toBeLessThanOrEqual(
        expired?.expiresAt.getTime() ?? 0,
      );
      // The body carries no organisation data.
      const res = await get("/v1/members", a.bearer, org);
      expect(JSON.stringify(res.body)).not.toContain(org);
      expect(JSON.stringify(res.body)).not.toContain(a.email);
      // Signing in again gives a new token that works; the old one stays dead.
      const fresh = await signIn(h, a.email);
      expect(await statuses(fresh.bearer, org)).toEqual([200, 200, 200]);
      expect(await statuses(a.bearer, org)).toEqual([401, 401, 401]);
    });

    it("a session that expires in the future works until the moment it is moved into the past", async () => {
      const a = await signUp(h);
      const org = await orgFor(a);
      for (const interval of ["1 second", "1 hour", "3 days"]) {
        await h.fx.admin(
          `update ps_auth.session set "expiresAt" = now() + $2::interval where "userId" = $1`,
          [a.userId, interval],
        );
        expect((await get("/v1/organization", a.bearer, org)).status, interval).toBe(200);
      }
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() - interval '1 millisecond' where "userId" = $1`,
        [a.userId],
      );
      expect((await get("/v1/organization", a.bearer, org)).status).toBe(401);
    });
  });

  describe("revoke", () => {
    it("sign-out ends that token on organisation routes at once; the person's other token keeps working", async () => {
      const a = await signUp(h);
      const org = await orgFor(a);
      const other = await signIn(h, a.email);
      expect(await statuses(a.bearer, org)).toEqual([200, 200, 200]);
      const out = await request(h.app)
        .post("/v1/auth/sign-out")
        .set("Authorization", `Bearer ${a.bearer}`);
      expect(out.status).toBe(200);
      expect(await statuses(a.bearer, org)).toEqual([401, 401, 401]);
      expect(await statuses(other.bearer, org)).toEqual([200, 200, 200]);
      expect(await sessionRows(a.userId)).toHaveLength(1);
    });

    it("a password change revokes every token of the person, the current one too, and leaves other people alone", async () => {
      const a = await signUp(h);
      const bystander = await signUp(h);
      const org = await orgFor(a);
      const bystanderOrg = await orgFor(bystander, "Bystander Org");
      const second = await signIn(h, a.email);
      const third = await signIn(h, a.email);
      const res = await request(h.app)
        .post("/v1/auth/change-password")
        .set("Authorization", `Bearer ${a.bearer}`)
        .set("Content-Type", "application/json")
        .send({ currentPassword: a.password, newPassword: OTHER_PASSWORD });
      expect(res.status).toBe(200);
      h.watch(OTHER_PASSWORD);
      for (const bearer of [a.bearer, second.bearer, third.bearer]) {
        expect(await statuses(bearer, org), bearer.slice(0, 6)).toEqual([401, 401, 401]);
      }
      expect(await statuses(bystander.bearer, bystanderOrg)).toEqual([200, 200, 200]);
      // A new sign-in with the new password is a new token with the same rights.
      const again = await signIn(h, a.email, OTHER_PASSWORD);
      expect(again.status).toBe(200);
      expect(await statuses(again.bearer, org)).toEqual([200, 200, 200]);
    });

    it("every kind of dead token gets the same 401: expired, revoked, deleted, raw, forged and unknown", async () => {
      const org = await orgFor(await signUp(h), "Dead Token Org");
      const expired = await signUp(h);
      const revoked = await signUp(h);
      const deleted = await signUp(h);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() - interval '1 minute' where "userId" = $1`,
        [expired.userId],
      );
      await request(h.app)
        .post("/v1/auth/sign-out")
        .set("Authorization", `Bearer ${revoked.bearer}`);
      await h.fx.admin('delete from ps_auth.session where "userId" = $1', [deleted.userId]);
      const bodies: { code: string | undefined; message: string | undefined }[] = [];
      for (const bearer of [
        expired.bearer,
        revoked.bearer,
        deleted.bearer,
        deleted.rawToken,
        "forged.token",
        null,
      ]) {
        const res = await get("/v1/organization", bearer, org);
        expect(res.status).toBe(401);
        bodies.push(errorOf(res));
      }
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    });
  });

  it("no log line holds a bearer token, a raw token or a password", () => {
    const log = h.rawLog();
    for (const secret of h.watched) {
      if (secret.length >= 12) expect(log).not.toContain(secret);
    }
  });
});
