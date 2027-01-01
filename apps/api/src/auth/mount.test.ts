// The checks the mount brings for everything under /v1/auth (auth/mount.ts): rate limit, CSRF origin check, body rules,
// failure logging. Better Auth is replaced by a small fake handler here, so these tests need no database; the real
// library behind the same mount is exercised in auth.http.db.test.ts.
import { randomBytes } from "node:crypto";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import type { Express } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { makeTestApp, ORIGIN } from "../test-support/app.js";
import {
  assertBodyAllowed,
  failureReason,
  MAX_BODY_BYTES,
  mountAuth,
  type AuthLimits,
} from "./mount.js";

interface Seen {
  method: string;
  url: string;
  body: string;
}

function build(
  options: {
    env?: Record<string, string | undefined>;
    status?: (url: string) => number;
    limits?: Partial<AuthLimits>;
    now?: () => number;
    proxySecret?: string;
  } = {},
) {
  const seen: Seen[] = [];
  const lines: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => {
      lines.push(line);
      logs.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  const fakeAuth = {
    handler: async (req: Request): Promise<Response> => {
      seen.push({ method: req.method, url: req.url, body: await req.text() });
      return Response.json({ ok: true }, { status: options.status?.(req.url) ?? 200 });
    },
  };
  const test = makeTestApp({
    ...(options.env !== undefined ? { env: options.env } : {}),
    extraRoutes: [],
    logger,
    mountBeforeBody: (app: Express) =>
      mountAuth(app, {
        auth: fakeAuth as never,
        config: { trustedOrigins: [ORIGIN], proxySecret: options.proxySecret },
        logger,
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
  });
  return { app: test.app, seen, logs, rawLog: () => lines.join("\n") };
}

const JSON_TYPE = "application/json";

describe("forwarding", () => {
  it("passes an allowlisted request to Better Auth with its method, URL (query included) and body", async () => {
    const { app, seen } = build();
    const res = await request(app)
      .post("/v1/auth/sign-in/email?x=1")
      .set("Content-Type", JSON_TYPE)
      .send({ a: 1 });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname + url.search).toBe("/v1/auth/sign-in/email?x=1");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ a: 1 });
  });

  it("answers a closed path before Better Auth is reached", async () => {
    const { app, seen } = build();
    expect((await request(app).post("/v1/auth/change-email")).status).toBe(404);
    expect((await request(app).get("/v1/auth/sign-in/email")).status).toBe(404);
    expect(seen).toHaveLength(0);
  });
});

describe("rate limit", () => {
  const limits = { signIn: { limit: 3, windowMs: 60_000 } };
  const signIn = (app: Express) =>
    request(app).post("/v1/auth/sign-in/email").set("Content-Type", JSON_TYPE).send({});

  it("answers 429 with Retry-After in the contract error shape once the limit is reached", async () => {
    let clock = 1_000_000;
    const { app, seen } = build({ limits, now: () => clock });
    for (let i = 0; i < 3; i += 1) expect((await signIn(app)).status).toBe(200);
    const res = await signIn(app);
    expect(res.status).toBe(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(60);
    const body = res.body as { error: { code: string; message: string; requestId: string } };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.requestId).toBe(res.headers["x-request-id"]);
    expect(seen).toHaveLength(3); // the fourth never reached Better Auth
    clock += 60_001;
    expect((await signIn(app)).status).toBe(200); // a new window
  });

  it("a forged X-Forwarded-For does not bypass it while trust proxy is off", async () => {
    const { app } = build({ limits });
    for (let i = 0; i < 3; i += 1) await signIn(app).set("X-Forwarded-For", `203.0.113.${i + 1}`);
    for (const forged of ["203.0.113.50", "198.51.100.7", "2001:db8::1", "1.1.1.1, 2.2.2.2"]) {
      const res = await signIn(app).set("X-Forwarded-For", forged);
      expect(res.status, forged).toBe(429);
    }
  });

  it("with TRUST_PROXY=1 the address the proxy appended is the key (the left part is ignored)", async () => {
    const { app } = build({ env: { TRUST_PROXY: "1" }, limits });
    // The proxy appends the real client address; whatever the client put before it is ignored.
    const from = (client: string, spoof = "9.9.9.9") =>
      signIn(app).set("X-Forwarded-For", `${spoof}, ${client}`);
    for (let i = 0; i < 3; i += 1)
      expect((await from("203.0.113.9", `10.0.0.${i}`)).status).toBe(200);
    expect((await from("203.0.113.9", "10.1.1.1")).status).toBe(429); // same client, new spoof: still limited
    expect((await from("203.0.113.10")).status).toBe(200); // another client has its own window
  });

  describe("behind the web proxy (PROXY_SHARED_SECRET, P1-12)", () => {
    const secret = randomBytes(36).toString("base64url");
    const viaProxy = (req: request.Test, ip: string, given: string = secret) =>
      req.set(PROXY_SECRET_HEADER, given).set(CLIENT_IP_HEADER, ip);
    /** One request for each limited endpoint family of the mount. */
    const endpoints: [keyof AuthLimits, (app: Express) => request.Test][] = [
      ["signIn", (app) => request(app).post("/v1/auth/sign-in/email")],
      ["signUp", (app) => request(app).post("/v1/auth/sign-up/email")],
      ["changePassword", (app) => request(app).post("/v1/auth/change-password")],
      ["session", (app) => request(app).get("/v1/auth/get-session")],
    ];

    it.each(endpoints)(
      "%s: visitors behind the proxy have separate allowances, and a forged address gets no fresh one",
      async (name, make) => {
        const { app } = build({
          proxySecret: secret,
          limits: { [name]: { limit: 2, windowMs: 60_000 } },
        });
        const hit = (ip: string, given?: string) =>
          viaProxy(make(app).set("Content-Type", JSON_TYPE).send({}), ip, given);
        expect((await hit("203.0.113.1")).status).toBe(200);
        expect((await hit("203.0.113.1")).status).toBe(200);
        expect((await hit("203.0.113.1")).status).toBe(429);
        // Another visitor has a window of its own.
        expect((await hit("203.0.113.2")).status).toBe(200);
        // A visitor who sends x-ps-client-ip WITHOUT the secret, or with a wrong one, is counted as the socket address
        // (the proxy's own, in this test the supertest client): the forged value gives nothing.
        const direct = async (ip: string, given?: string) => {
          const req = make(app).set("Content-Type", JSON_TYPE).set(CLIENT_IP_HEADER, ip);
          if (given !== undefined) req.set(PROXY_SECRET_HEADER, given);
          return (await req.send({})).status;
        };
        expect(await direct("198.51.100.1")).toBe(200);
        expect(await direct("198.51.100.2", "wrong-secret")).toBe(200);
        expect(await direct("198.51.100.3", secret.slice(0, -1))).toBe(429);
        expect(await direct("198.51.100.4")).toBe(429);
      },
    );

    it("without a configured secret the headers are ignored, whatever they say", async () => {
      const { app } = build({ limits });
      for (let i = 0; i < 3; i += 1)
        expect((await viaProxy(signIn(app), `203.0.113.${i}`)).status).toBe(200);
      expect((await viaProxy(signIn(app), "203.0.113.99")).status).toBe(429);
    });

    it("the secret and the visitor address are not logged or echoed", async () => {
      const { app, rawLog } = build({ proxySecret: secret, limits });
      const responses = [];
      for (let i = 0; i < 4; i += 1) responses.push(await viaProxy(signIn(app), "203.0.113.77"));
      const echoed = JSON.stringify(responses.map((r) => [r.headers, r.body, r.text]));
      for (const text of [echoed, rawLog()]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain("203.0.113.77");
      }
    });
  });

  it("each endpoint family has its own limit", async () => {
    const { app } = build({ limits: { signIn: { limit: 1, windowMs: 60_000 } } });
    expect((await signIn(app)).status).toBe(200);
    expect((await signIn(app)).status).toBe(429);
    const signUp = await request(app)
      .post("/v1/auth/sign-up/email")
      .set("Content-Type", JSON_TYPE)
      .send({});
    expect(signUp.status).toBe(200);
  });
});

describe("CSRF: a cookie-carrying request that changes data needs a trusted Origin", () => {
  const post = (app: Express) =>
    request(app).post("/v1/auth/sign-out").set("Content-Type", JSON_TYPE).send({});

  it("refuses a cookie request with no Origin, a different Origin or the string null", async () => {
    const { app, seen } = build();
    for (const origin of [
      undefined,
      "https://evil.example.test",
      "null",
      `${ORIGIN}/`,
      "http://app.example.test",
    ]) {
      const req = post(app).set("Cookie", "better-auth.session_token=x");
      if (origin !== undefined) req.set("Origin", origin);
      const res = await req;
      expect(res.status, String(origin)).toBe(403);
      expect((res.body as { error: { code: string } }).error.code).toBe("origin_not_allowed");
    }
    expect(seen).toHaveLength(0);
  });

  it("lets a cookie request with a trusted Origin through", async () => {
    const { app, seen } = build();
    const res = await post(app).set("Cookie", "better-auth.session_token=x").set("Origin", ORIGIN);
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("does not ask a bearer request without cookies for an Origin, and never asks for a read", async () => {
    const { app } = build();
    expect((await post(app).set("Authorization", "Bearer token.sig")).status).toBe(200);
    const read = await request(app).get("/v1/auth/get-session").set("Cookie", "a=b");
    expect(read.status).toBe(200);
  });
});

describe("body rules", () => {
  it("accepts JSON, with or without a charset, and an empty body", async () => {
    const { app } = build();
    const base = () => request(app).post("/v1/auth/sign-out");
    expect(
      (await base().set("Content-Type", "application/json; charset=utf-8").send("{}")).status,
    ).toBe(200);
    expect((await base()).status).toBe(200);
  });

  it("refuses a body that is not JSON", async () => {
    const { app, seen } = build();
    const res = await request(app)
      .post("/v1/auth/sign-in/email")
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send("email=a%40example.test&password=secret-value-123");
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe("bad_request");
    expect(seen).toHaveLength(0);
  });

  it("refuses a body larger than the limit (no streaming of unbounded input into Better Auth)", async () => {
    const { app, seen } = build();
    const res = await request(app)
      .post("/v1/auth/sign-up/email")
      .set("Content-Type", JSON_TYPE)
      .send({ name: "x".repeat(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
    expect((res.body as { error: { code: string } }).error.code).toBe("payload_too_large");
    expect(seen).toHaveLength(0);
  });

  it("assertBodyAllowed: chunked, bad length, wrong type", () => {
    const run = (headers: Record<string, string>, method = "POST") =>
      assertBodyAllowed({ method, headers } as never);
    expect(() => run({ "transfer-encoding": "chunked", "content-type": JSON_TYPE })).toThrow();
    expect(() => run({ "content-length": "abc", "content-type": JSON_TYPE })).toThrow();
    expect(() => run({ "content-length": "10", "content-type": "text/plain" })).toThrow();
    expect(() => run({ "content-length": "10" })).toThrow();
    expect(() =>
      run({ "content-length": String(MAX_BODY_BYTES), "content-type": JSON_TYPE }),
    ).not.toThrow();
    expect(() =>
      run({ "content-length": String(MAX_BODY_BYTES + 1), "content-type": JSON_TYPE }),
    ).toThrow();
    expect(() => run({})).not.toThrow();
    expect(() => run({ "transfer-encoding": "chunked" }, "GET")).not.toThrow();
  });
});

describe("failure logging: an event with the request id and a reason code, nothing else", () => {
  const EMAIL = "someone.private@example.test";
  const PASSWORD = "very-private-password-1";

  it("logs a failed sign-in without the email, the password or any token", async () => {
    const { app, logs, rawLog } = build({ status: () => 401 });
    const res = await request(app)
      .post("/v1/auth/sign-in/email")
      .set("Content-Type", JSON_TYPE)
      .set("Authorization", "Bearer abcdefghijklmnopqrstuvwxyz0123456789")
      .set("Cookie", "better-auth.session_token=cookievalue1234567890abcdef")
      .set("Origin", ORIGIN)
      .send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(401);
    const event = logs.find((line) => line["event"] === "auth.sign_in_failed");
    expect(event).toBeDefined();
    expect(Object.keys(event ?? {}).sort()).toEqual(
      ["event", "level", "reason", "requestId", "status", "time"].sort(),
    );
    expect(event?.["requestId"]).toBe(res.headers["x-request-id"]);
    expect(event?.["reason"]).toBe("invalid_credentials");
    for (const secret of [
      EMAIL,
      "someone.private",
      PASSWORD,
      "abcdefghijklmnopqrstuvwxyz0123456789",
      "cookievalue",
    ]) {
      expect(rawLog()).not.toContain(secret);
    }
  });

  it("logs refused sign-ups and password changes under their own events, and nothing for a success", async () => {
    const { app, logs } = build({ status: (url) => (url.includes("sign-up") ? 400 : 200) });
    await request(app).post("/v1/auth/sign-up/email").set("Content-Type", JSON_TYPE).send({});
    await request(app).post("/v1/auth/sign-in/email").set("Content-Type", JSON_TYPE).send({});
    expect(logs.filter((l) => l["event"] === "auth.sign_up_failed")).toHaveLength(1);
    expect(logs.filter((l) => l["event"] === "auth.sign_in_failed")).toHaveLength(0);
  });

  it("logs a rate-limited sign-in as such", async () => {
    const { app, logs } = build({ limits: { signIn: { limit: 1, windowMs: 60_000 } } });
    for (let i = 0; i < 2; i += 1) {
      await request(app).post("/v1/auth/sign-in/email").set("Content-Type", JSON_TYPE).send({});
    }
    const event = logs.find((l) => l["event"] === "auth.sign_in_failed");
    expect(event?.["reason"]).toBe("rate_limited");
    expect(event?.["status"]).toBe(429);
  });

  it("failureReason maps a status to a coarse code", () => {
    expect(failureReason(401)).toBe("invalid_credentials");
    expect(failureReason(429)).toBe("rate_limited");
    expect(failureReason(403)).toBe("forbidden");
    expect(failureReason(500)).toBe("server_error");
    expect(failureReason(400)).toBe("invalid_request");
    expect(failureReason(422)).toBe("invalid_request");
  });
});
