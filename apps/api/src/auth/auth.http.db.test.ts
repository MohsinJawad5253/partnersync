// P1-06 over real HTTP: the real application as `composeApp` builds it (real Better Auth, the real session resolver, the
// real mount) against a throwaway migrated database, directly and through the PgBouncer twin (transaction pooling, no
// named prepared statements). Run with `pnpm test:db`. Everything is synthetic.
import { randomBytes } from "node:crypto";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestResetToken } from "./reset-token.js";
import {
  cookieHeader,
  createHarness,
  OTHER_PASSWORD,
  PASSWORD,
  signIn,
  signUp,
  trustedOrigin,
  uniqueEmail,
  whoAmI,
  type Harness,
} from "../test-support/auth-harness.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface SessionRow {
  expiresAt: Date;
  token: string;
  ipAddress: string | null;
}

async function sessionRows(h: Harness, userId: string): Promise<SessionRow[]> {
  const { rows } = await h.fx.admin<SessionRow>(
    'select "expiresAt", token, "ipAddress" from ps_auth.session where "userId" = $1 order by "createdAt"',
    [userId],
  );
  return rows;
}

const sessionGet = (h: Harness, creds: { bearer?: string; cookie?: string }) => {
  const req = request(h.app).get("/v1/test/session");
  if (creds.bearer !== undefined) req.set("Authorization", `Bearer ${creds.bearer}`);
  if (creds.cookie !== undefined) req.set("Cookie", creds.cookie);
  return req;
};

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("Better Auth over HTTP, database %s", (_label, pooled) => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ pooled });
  });
  afterAll(async () => {
    await h?.dispose();
  });

  describe("sign-up and sign-in", () => {
    it("sign-up creates the user, a hashed credential and a 7-day session with the right cookie attributes", async () => {
      const mixed = `Mixed.Case${Date.now()}@Example.TEST`;
      const email = mixed.toLowerCase();
      h.watch(mixed, email);
      const res = await request(h.app)
        .post("/v1/auth/sign-up/email")
        .set("Content-Type", "application/json")
        .send({ name: "Test Person", email: mixed, password: PASSWORD });
      expect(res.status).toBe(200);
      const body = res.body as {
        token: string;
        user: { id: string; email: string; emailVerified: boolean };
      };
      expect(body.user.email).toBe(email); // stored lower-cased
      expect(body.user.emailVerified).toBe(false);
      h.watch(PASSWORD, body.token);

      const cookie = (res.get("Set-Cookie") ?? []).find((c) =>
        c.startsWith("better-auth.session_token="),
      );
      expect(cookie).toBeDefined();
      expect(cookie).toMatch(/;\s*HttpOnly/i);
      expect(cookie).toMatch(/;\s*SameSite=Lax/i);
      expect(cookie).toMatch(/;\s*Path=\//i);
      expect(cookie).toMatch(/;\s*Max-Age=604800\b/i);
      expect(cookie).not.toMatch(/;\s*Secure/i); // development: plain http on localhost
      expect(res.headers["set-auth-token"]).toBeTruthy();
      expect(res.headers["cache-control"]).toBe("no-store");

      const account = await h.fx.admin<{ password: string; providerId: string }>(
        'select password, "providerId" from ps_auth.account where "userId" = $1',
        [body.user.id],
      );
      expect(account.rows).toHaveLength(1);
      expect(account.rows[0]?.providerId).toBe("credential");
      expect(account.rows[0]?.password).not.toContain(PASSWORD);
      expect(account.rows[0]?.password).toMatch(/^[0-9a-f]+:[0-9a-f]+$/); // salt:scrypt hash

      const [session, ...more] = await sessionRows(h, body.user.id);
      expect(more).toHaveLength(0);
      expect(
        Math.abs((session?.expiresAt.getTime() ?? 0) - (Date.now() + 7 * DAY_MS)),
      ).toBeLessThan(5 * 60_000);
      expect(session?.ipAddress ?? "").toBe(""); // no client address is stored (Better Auth writes an empty string)
    });

    it("refuses a duplicate email, a bad email and a short or empty password, and writes nothing", async () => {
      const a = await signUp(h);
      const post = (body: object) =>
        request(h.app)
          .post("/v1/auth/sign-up/email")
          .set("Content-Type", "application/json")
          .send(body);
      expect((await post({ name: "x", email: a.email, password: PASSWORD })).status).toBe(422);
      expect((await post({ name: "x", email: "not-an-email", password: PASSWORD })).status).toBe(
        400,
      );
      expect((await post({ name: "x", email: uniqueEmail(), password: "short" })).status).toBe(400);
      expect((await post({ name: "x", email: uniqueEmail(), password: "" })).status).toBe(400);
      const count = await h.fx.admin<{ n: number }>(
        'select count(*)::int as n from ps_auth."user" where email = $1',
        [a.email],
      );
      expect(count.rows[0]?.n).toBe(1);
    });

    it("sign-in works for a cookie client and a bearer client; get-session shows who is signed in", async () => {
      const a = await signUp(h);
      const s = await signIn(h, a.email);
      expect(s.status).toBe(200);
      expect(s.bearer).not.toBe("");
      expect(s.cookie).toContain("better-auth.session_token=");
      expect(await whoAmI(h, { bearer: s.bearer })).toEqual({ status: 200, userId: a.userId });
      expect(await whoAmI(h, { cookie: s.cookie })).toEqual({ status: 200, userId: a.userId });
      expect(await whoAmI(h, {})).toEqual({ status: 200, userId: null }); // signed out: a null session, not an error
      // e-mail case does not matter at sign-in
      expect((await signIn(h, a.email.toUpperCase())).status).toBe(200);
    });

    it("an unknown email and a wrong password give the same status and the same body", async () => {
      const a = await signUp(h);
      const wrongPassword = await signIn(h, a.email, "not-the-right-password-9");
      const unknown = await request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Content-Type", "application/json")
        .send({ email: uniqueEmail("nobody"), password: PASSWORD });
      const wrong = await request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Content-Type", "application/json")
        .send({ email: a.email, password: "not-the-right-password-9" });
      expect(wrongPassword.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.status).toBe(unknown.status);
      expect(wrong.body).toEqual(unknown.body);
      expect((unknown.body as { code: string }).code).toBe("INVALID_EMAIL_OR_PASSWORD");
      expect(wrong.text).toBe(unknown.text);
      expect(wrong.get("Set-Cookie")).toBeUndefined();
      expect(wrong.headers["set-auth-token"]).toBeUndefined();
    });

    it("logs a failed sign-in as an event with the request id and a reason, and never the email or the password", async () => {
      const a = await signUp(h);
      const before = h.logs.length;
      const res = await request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Content-Type", "application/json")
        .send({ email: a.email, password: "wrong-password-value-77" });
      expect(res.status).toBe(401);
      const events = h.logs.slice(before).filter((l) => l["event"] === "auth.sign_in_failed");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        requestId: res.headers["x-request-id"],
        status: 401,
        reason: "invalid_credentials",
        level: "warn",
      });
      expect(Object.keys(events[0] ?? {}).sort()).toEqual(
        ["event", "level", "reason", "requestId", "status", "time"].sort(),
      );
      const text = h.rawLog();
      expect(text).not.toContain("wrong-password-value-77");
      expect(text).not.toContain(a.email);
      expect(text).not.toContain(a.email.split("@")[0] ?? "");
    });
  });

  describe("bearer tokens", () => {
    it("the signed token authenticates a declared route as bearer; the raw database value is refused (requireSignature)", async () => {
      const a = await signUp(h);
      const ok = await sessionGet(h, { bearer: a.bearer });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ actorUserId: a.userId, via: "bearer" });

      // The raw token is stored in plain text (ADR 0004 accepted risk) and is what a database read would give.
      const [row] = await sessionRows(h, a.userId);
      expect(row?.token).toBe(a.rawToken);
      expect(a.bearer.startsWith(`${a.rawToken}.`)).toBe(true);
      expect((await sessionGet(h, { bearer: a.rawToken })).status).toBe(401);
      expect((await sessionGet(h, { bearer: `${a.rawToken}.invalidsignature` })).status).toBe(401);
      expect((await sessionGet(h, { bearer: "garbage" })).status).toBe(401);
      expect((await sessionGet(h, { bearer: "" })).status).toBe(401);
      expect((await whoAmI(h, { bearer: a.rawToken })).userId).toBeNull();
    });

    it("a cookie session is reported as cookie", async () => {
      const a = await signUp(h);
      const res = await sessionGet(h, { cookie: a.cookie });
      expect(res.body).toEqual({ actorUserId: a.userId, via: "cookie" });
    });

    it("a bearer header with an invalid token is not rescued by a valid cookie (the cookie is not looked at)", async () => {
      const a = await signUp(h);
      const res = await sessionGet(h, { bearer: "invalid.token", cookie: a.cookie });
      expect(res.status).toBe(401);
    });

    it("sign-out revokes a bearer token at once; the next request is 401, and signing out again is harmless", async () => {
      const a = await signUp(h);
      const other = await signIn(h, a.email); // a second session of the same person
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(200);
      const out = await request(h.app)
        .post("/v1/auth/sign-out")
        .set("Authorization", `Bearer ${a.bearer}`);
      expect(out.status).toBe(200);
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(401);
      expect((await sessionGet(h, { bearer: other.bearer })).status).toBe(200); // only that session ended
      const again = await request(h.app)
        .post("/v1/auth/sign-out")
        .set("Authorization", `Bearer ${a.bearer}`);
      expect(again.status).toBeLessThan(500);
      expect((await sessionRows(h, a.userId)).length).toBe(1);
    });

    it("a session removed straight from the database is refused on the very next request (no cookie cache)", async () => {
      const a = await signUp(h);
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(200);
      await h.fx.admin('delete from ps_auth.session where "userId" = $1', [a.userId]);
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(401);
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(401);
    });

    it("an expired session is refused, with the cookie and with the token", async () => {
      const a = await signUp(h);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() - interval '1 minute' where "userId" = $1`,
        [a.userId],
      );
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(401);
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(401);
      expect((await whoAmI(h, { cookie: a.cookie })).userId).toBeNull();
    });
  });

  describe("sessions slide: 7 days from the last use, refreshed once a day", () => {
    it("a session older than a day is extended to a full 7 days again, and the cookie is re-issued for a cookie client", async () => {
      const a = await signUp(h);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() + interval '2 days' where "userId" = $1`,
        [a.userId],
      );
      const res = await sessionGet(h, { cookie: a.cookie });
      expect(res.status).toBe(200);
      const [row] = await sessionRows(h, a.userId);
      expect(Math.abs((row?.expiresAt.getTime() ?? 0) - (Date.now() + 7 * DAY_MS))).toBeLessThan(
        5 * 60_000,
      );
      const renewed = (res.get("Set-Cookie") ?? []).find((c) =>
        c.startsWith("better-auth.session_token="),
      );
      expect(renewed, "the browser cookie must slide with the session").toBeDefined();
      expect(renewed).toMatch(/Max-Age=604800/i);
      expect(renewed).toMatch(/HttpOnly/i);
      // the renewed cookie works
      expect((await sessionGet(h, { cookie: cookieHeader(res.get("Set-Cookie")) })).status).toBe(
        200,
      );
    });

    it("a bearer session slides in the database; there is no cookie to send", async () => {
      const a = await signUp(h);
      await h.fx.admin(
        `update ps_auth.session set "expiresAt" = now() + interval '2 days' where "userId" = $1`,
        [a.userId],
      );
      const res = await sessionGet(h, { bearer: a.bearer });
      expect(res.status).toBe(200);
      expect(res.get("Set-Cookie")).toBeUndefined();
      const [row] = await sessionRows(h, a.userId);
      expect(Math.abs((row?.expiresAt.getTime() ?? 0) - (Date.now() + 7 * DAY_MS))).toBeLessThan(
        5 * 60_000,
      );
    });

    it("a session used again within the day is left alone", async () => {
      const a = await signUp(h);
      const [before] = await sessionRows(h, a.userId);
      const res = await sessionGet(h, { cookie: a.cookie });
      expect(res.get("Set-Cookie")).toBeUndefined();
      const [after] = await sessionRows(h, a.userId);
      expect(after?.expiresAt.getTime()).toBe(before?.expiresAt.getTime());
    });
  });

  describe("CSRF: a cookie request that changes data needs a trusted Origin", () => {
    it("cookie sign-out without a trusted Origin is refused and changes nothing; with one it works", async () => {
      const a = await signUp(h);
      const out = (origin?: string) => {
        const req = request(h.app)
          .post("/v1/auth/sign-out")
          .set("Cookie", a.cookie)
          .set("Content-Type", "application/json");
        if (origin !== undefined) req.set("Origin", origin);
        return req.send({});
      };
      for (const origin of [undefined, "https://evil.example.test", "null"]) {
        const res = await out(origin);
        expect(res.status, String(origin)).toBe(403);
        expect((res.body as { error: { code: string } }).error.code).toBe("origin_not_allowed");
      }
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(200); // still signed in
      expect((await out(trustedOrigin)).status).toBe(200);
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(401);
    });

    it("a declared route is protected the same way: cookie POST needs the Origin, bearer POST does not", async () => {
      const a = await signUp(h);
      const post = () => request(h.app).post("/v1/test/session").send({ name: "x" });
      expect((await post().set("Cookie", a.cookie)).status).toBe(403);
      expect(
        (await post().set("Cookie", a.cookie).set("Origin", "https://evil.example.test")).status,
      ).toBe(403);
      expect((await post().set("Cookie", a.cookie).set("Origin", trustedOrigin)).status).toBe(200);
      expect((await post().set("Authorization", `Bearer ${a.bearer}`)).status).toBe(200);
    });

    it("a cookie sign-in from an untrusted origin is refused (login CSRF), before any password is checked", async () => {
      const a = await signUp(h);
      const res = await request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Cookie", "x=1")
        .set("Origin", "https://evil.example.test")
        .set("Content-Type", "application/json")
        .send({ email: a.email, password: a.password });
      expect(res.status).toBe(403);
      expect(res.get("Set-Cookie")).toBeUndefined();
      // Better Auth's own check covers a browser that sends an Origin but no cookie
      const noCookie = await request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Origin", "https://evil.example.test")
        .set("Content-Type", "application/json")
        .send({ email: a.email, password: a.password });
      expect(noCookie.status).toBe(403);
      expect(noCookie.get("Set-Cookie")).toBeUndefined();
    });
  });

  describe("password change ends every session, the current one too", () => {
    const change = (h2: Harness, creds: { bearer?: string; cookie?: string }, body: object) => {
      const req = request(h2.app)
        .post("/v1/auth/change-password")
        .set("Content-Type", "application/json");
      if (creds.bearer !== undefined) req.set("Authorization", `Bearer ${creds.bearer}`);
      if (creds.cookie !== undefined) req.set("Cookie", creds.cookie).set("Origin", trustedOrigin);
      return req.send(body);
    };

    it("with a bearer token: all sessions (cookie and bearer, current and others) get 401; the new password works; the old does not", async () => {
      const a = await signUp(h);
      const second = await signIn(h, a.email);
      const third = await signIn(h, a.email);
      const bystander = await signUp(h);
      expect((await sessionRows(h, a.userId)).length).toBe(3);

      const res = await change(
        h,
        { bearer: a.bearer },
        { currentPassword: a.password, newPassword: OTHER_PASSWORD },
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: true });
      expect(res.headers["set-auth-token"]).toBeUndefined(); // no replacement session is handed out
      for (const line of res.get("Set-Cookie") ?? []) expect(line).toMatch(/Max-Age=0/i); // only deletions

      for (const creds of [
        { bearer: a.bearer },
        { cookie: a.cookie },
        { bearer: second.bearer },
        { cookie: third.cookie },
      ]) {
        expect((await sessionGet(h, creds)).status).toBe(401);
      }
      expect(await sessionRows(h, a.userId)).toHaveLength(0);
      expect((await sessionGet(h, { bearer: bystander.bearer })).status).toBe(200); // another person is untouched
      expect((await signIn(h, a.email, a.password)).status).toBe(401);
      expect((await signIn(h, a.email, OTHER_PASSWORD)).status).toBe(200);
      h.watch(OTHER_PASSWORD);
    });

    it("with a cookie (trusted Origin): the same, and the cookie is cleared", async () => {
      const a = await signUp(h);
      const other = await signIn(h, a.email);
      const res = await change(
        h,
        { cookie: a.cookie },
        { currentPassword: a.password, newPassword: OTHER_PASSWORD },
      );
      expect(res.status).toBe(200);
      expect(
        (res.get("Set-Cookie") ?? []).some(
          (c) => /^better-auth\.session_token=;/.test(c) && /Max-Age=0/i.test(c),
        ),
      ).toBe(true);
      expect((await sessionGet(h, { cookie: a.cookie })).status).toBe(401);
      expect((await sessionGet(h, { bearer: other.bearer })).status).toBe(401);
    });

    it("a cookie change without a trusted Origin is refused and changes nothing", async () => {
      const a = await signUp(h);
      const res = await request(h.app)
        .post("/v1/auth/change-password")
        .set("Cookie", a.cookie)
        .set("Content-Type", "application/json")
        .send({ currentPassword: a.password, newPassword: OTHER_PASSWORD });
      expect(res.status).toBe(403);
      expect((await signIn(h, a.email, a.password)).status).toBe(200);
    });

    it("a wrong current password or a too short new one is refused, nothing changes, every session stays", async () => {
      const a = await signUp(h);
      const wrong = await change(
        h,
        { bearer: a.bearer },
        { currentPassword: "wrong-current-password", newPassword: OTHER_PASSWORD },
      );
      expect(wrong.status).toBe(400);
      const short = await change(
        h,
        { bearer: a.bearer },
        { currentPassword: a.password, newPassword: "short" },
      );
      expect(short.status).toBe(400);
      const unauth = await change(
        h,
        {},
        { currentPassword: a.password, newPassword: OTHER_PASSWORD },
      );
      expect(unauth.status).toBe(401);
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(200);
      expect((await signIn(h, a.email, a.password)).status).toBe(200);
      expect((await signIn(h, a.email, OTHER_PASSWORD)).status).toBe(401);
      const failures = h.logs.filter((l) => l["event"] === "auth.change_password_failed");
      expect(failures.length).toBeGreaterThanOrEqual(3);
      expect(h.rawLog()).not.toContain("wrong-current-password");
    });
  });

  describe("password reset (server side only: the public endpoints are switched off)", () => {
    it("the public reset endpoints answer 404 and create nothing", async () => {
      const a = await signUp(h);
      const before = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from ps_auth.verification",
      );
      const requestReset = await request(h.app)
        .post("/v1/auth/request-password-reset")
        .set("Content-Type", "application/json")
        .send({ email: a.email, redirectTo: trustedOrigin });
      const reset = await request(h.app)
        .post("/v1/auth/reset-password")
        .set("Content-Type", "application/json")
        .send({ token: "x".repeat(24), newPassword: OTHER_PASSWORD });
      expect(requestReset.status).toBe(404);
      expect(reset.status).toBe(404);
      const after = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from ps_auth.verification",
      );
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    });

    it("GET /v1/auth/reset-password/:token with a VALID token is blocked before Better Auth, and no token appears anywhere", async () => {
      const a = await signUp(h);
      const token = await requestResetToken(h.runtime.auth, a.email);
      expect(token).toMatch(/^[A-Za-z0-9]{24}$/);
      if (token === null) return;
      h.watch(token);
      const callback = encodeURIComponent(`${trustedOrigin}/reset`);

      // Positive control: without the block, Better Auth itself would redirect and echo the token in Location.
      const bare = await h.runtime.auth.handler(
        new Request(`${h.config.baseUrl}/v1/auth/reset-password/${token}?callbackURL=${callback}`),
      );
      expect(bare.status).toBe(302);
      expect(bare.headers.get("location")).toContain(token);

      for (const path of [
        `/v1/auth/reset-password/${token}?callbackURL=${callback}`,
        `/v1/auth/reset-password/${token}`,
        `/V1/AUTH/reset-password/${token}?callbackURL=${callback}`,
      ]) {
        const res = await request(h.app).get(path);
        expect(res.status, path).toBe(404);
        expect((res.body as { error: { code: string } }).error.code).toBe("not_found");
        expect(res.headers["location"]).toBeUndefined();
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        expect(res.text).not.toContain(token);
        expect(JSON.stringify(res.headers)).not.toContain(token);
      }

      // Hashed storage (ADR 0004 condition 1): the token is nowhere in the database, yet it is still valid.
      const rows = await h.fx.admin<{ identifier: string; value: string }>(
        "select identifier, value from ps_auth.verification where value = $1",
        [a.userId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.identifier).not.toContain(token);
      expect(rows.rows[0]?.identifier).not.toContain("reset-password");
      expect(h.rawLog()).not.toContain(token);
      await h.runtime.auth.api.resetPassword({ body: { token, newPassword: OTHER_PASSWORD } });
      expect((await signIn(h, a.email, OTHER_PASSWORD)).status).toBe(200);
    });

    it("a reset ends every session of that person only, and the token works once", async () => {
      const a = await signUp(h);
      const second = await signIn(h, a.email);
      const bystander = await signUp(h);
      const token = await requestResetToken(h.runtime.auth, a.email);
      if (token === null) throw new Error("no token");
      h.watch(token);
      await h.runtime.auth.api.resetPassword({ body: { token, newPassword: OTHER_PASSWORD } });
      expect((await sessionGet(h, { bearer: a.bearer })).status).toBe(401);
      expect((await sessionGet(h, { cookie: second.cookie })).status).toBe(401);
      expect((await sessionGet(h, { bearer: bystander.bearer })).status).toBe(200);
      await expect(
        h.runtime.auth.api.resetPassword({ body: { token, newPassword: PASSWORD } }),
      ).rejects.toMatchObject({ status: "BAD_REQUEST" });
      expect((await signIn(h, a.email, OTHER_PASSWORD)).status).toBe(200);
      expect((await signIn(h, a.email, PASSWORD)).status).toBe(401);
    });

    it("an expired token and an unknown token are refused", async () => {
      const a = await signUp(h);
      const token = await requestResetToken(h.runtime.auth, a.email);
      if (token === null) throw new Error("no token");
      await h.fx.admin(
        `update ps_auth.verification set "expiresAt" = now() - interval '1 minute' where value = $1`,
        [a.userId],
      );
      await expect(
        h.runtime.auth.api.resetPassword({ body: { token, newPassword: OTHER_PASSWORD } }),
      ).rejects.toMatchObject({ status: "BAD_REQUEST" });
      await expect(
        h.runtime.auth.api.resetPassword({
          body: { token: "x".repeat(24), newPassword: OTHER_PASSWORD },
        }),
      ).rejects.toMatchObject({ status: "BAD_REQUEST" });
      expect((await signIn(h, a.email, a.password)).status).toBe(200);
    });

    it("asking for a token for an unknown email returns null and creates nothing", async () => {
      const before = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from ps_auth.verification",
      );
      expect(await requestResetToken(h.runtime.auth, uniqueEmail("nobody"))).toBeNull();
      const after = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from ps_auth.verification",
      );
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    });
  });

  it("no token, password, cookie or full email from any of the above appears in the log", () => {
    const text = h.rawLog();
    expect(h.watched.length).toBeGreaterThan(10);
    for (const value of h.watched) {
      if (value === "") continue;
      expect(text, `the log contains a watched value starting ${value.slice(0, 4)}`).not.toContain(
        value,
      );
    }
    expect(text).not.toMatch(/@example\.test/);
    expect(text).not.toContain("better-auth.session_token");
  });
});

describe("rate limits on the credential endpoints, with the real Better Auth behind them", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({
      limits: { signIn: { limit: 3, windowMs: 60_000 }, signUp: { limit: 2, windowMs: 60_000 } },
    });
  });
  afterAll(async () => {
    await h?.dispose();
  });

  it("sign-in: 429 with Retry-After in the contract shape after the limit; a forged X-Forwarded-For does not help", async () => {
    const a = await signUp(h); // 1 of 2 sign-ups
    const attempt = (forwarded?: string) => {
      const req = request(h.app)
        .post("/v1/auth/sign-in/email")
        .set("Content-Type", "application/json");
      if (forwarded !== undefined) req.set("X-Forwarded-For", forwarded);
      return req.send({ email: a.email, password: "wrong-password-value-55" });
    };
    expect((await attempt()).status).toBe(401);
    expect((await attempt("203.0.113.1")).status).toBe(401);
    expect((await attempt("203.0.113.2")).status).toBe(401);
    for (const forged of [undefined, "203.0.113.3", "198.51.100.200", "::1", "1.2.3.4, 5.6.7.8"]) {
      const res = await attempt(forged);
      expect(res.status, String(forged)).toBe(429);
      expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      const body = res.body as { error: { code: string; requestId: string } };
      expect(body.error.code).toBe("rate_limited");
      expect(body.error.requestId).toBe(res.headers["x-request-id"]);
    }
    // a correct password is blocked too while the limit holds (the limiter counts attempts, not failures)
    const good = await request(h.app)
      .post("/v1/auth/sign-in/email")
      .set("Content-Type", "application/json")
      .send({ email: a.email, password: a.password });
    expect(good.status).toBe(429);
    const limited = h.logs.filter(
      (l) => l["event"] === "auth.sign_in_failed" && l["reason"] === "rate_limited",
    );
    expect(limited.length).toBeGreaterThanOrEqual(5);
  });

  it("behind the web proxy: visitors the proxy names have separate allowances; a forged address without the secret does not (P1-12)", async () => {
    const secret = randomBytes(36).toString("base64url");
    const proxied = await createHarness({
      env: { PROXY_SHARED_SECRET: secret },
      limits: { signIn: { limit: 2, windowMs: 60_000 } },
    });
    try {
      const attempt = (ip: string, given?: string) => {
        const req = request(proxied.app)
          .post("/v1/auth/sign-in/email")
          .set("Content-Type", "application/json")
          .set(CLIENT_IP_HEADER, ip);
        if (given !== undefined) req.set(PROXY_SECRET_HEADER, given);
        return req.send({ email: uniqueEmail(), password: "wrong-password-value-55" });
      };
      expect((await attempt("203.0.113.1", secret)).status).toBe(401);
      expect((await attempt("203.0.113.1", secret)).status).toBe(401);
      expect((await attempt("203.0.113.1", secret)).status).toBe(429);
      expect((await attempt("203.0.113.2", secret)).status).toBe(401); // another visitor
      // Without the secret the named address counts for nothing: the socket address has two attempts, then 429.
      expect((await attempt("198.51.100.1")).status).toBe(401);
      expect((await attempt("198.51.100.2", "wrong")).status).toBe(401);
      expect((await attempt("198.51.100.3")).status).toBe(429);
      expect(proxied.rawLog()).not.toContain(secret);
    } finally {
      await proxied.dispose();
    }
  });

  it("sign-up has its own, lower limit", async () => {
    const post = () =>
      request(h.app)
        .post("/v1/auth/sign-up/email")
        .set("Content-Type", "application/json")
        .send({ name: "x", email: uniqueEmail(), password: PASSWORD });
    expect((await post()).status).toBe(200); // the second of two (the first was used in the test above)
    const blocked = await post();
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
  });
});
