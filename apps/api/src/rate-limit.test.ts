import { randomBytes } from "node:crypto";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  clientKey,
  createRateLimiter,
  enforceRateLimit,
  rateLimitMiddleware,
  ROUTE_LIMIT_DEFAULTS,
  visitorAddress,
} from "./rate-limit.js";
import { errorHandler } from "./middleware.js";
import { silentLogger } from "./logger.js";
import { makeTestApp } from "./test-support/app.js";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("createRateLimiter", () => {
  it("allows `limit` hits per window and then blocks until the window ends", () => {
    const c = clock();
    const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: c.now });
    expect([1, 2, 3].map(() => limiter.hit("a").allowed)).toEqual([true, true, true]);
    const blocked = limiter.hit("a");
    expect(blocked).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 60 });
    c.advance(30_000);
    expect(limiter.hit("a")).toMatchObject({ allowed: false, retryAfterSeconds: 30 });
    c.advance(30_000);
    expect(limiter.hit("a")).toMatchObject({ allowed: true, remaining: 2 });
  });

  it("counts each key separately", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, now: clock().now });
    expect(limiter.hit("a").allowed).toBe(true);
    expect(limiter.hit("b").allowed).toBe(true);
    expect(limiter.hit("a").allowed).toBe(false);
  });

  it("keeps memory bounded: expired windows go first, then the oldest keys", () => {
    const c = clock();
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 10, now: c.now });
    for (let i = 0; i < 10; i += 1) limiter.hit(`k${i}`);
    expect(limiter.size()).toBe(10);
    c.advance(1000); // all ten are expired
    limiter.hit("fresh");
    expect(limiter.size()).toBe(1);

    // All live: the table never grows past maxKeys, and the oldest key is the one dropped.
    for (let i = 0; i < 50; i += 1) limiter.hit(`live${i}`);
    expect(limiter.size()).toBeLessThanOrEqual(10);
    expect(limiter.hit("live49").allowed).toBe(false);
    expect(limiter.hit("live0").allowed).toBe(true);
  });

  it("refuses nonsense options", () => {
    expect(() => createRateLimiter({ limit: 0, windowMs: 1000 })).toThrow(RangeError);
    expect(() => createRateLimiter({ limit: 1, windowMs: 0 })).toThrow(RangeError);
  });
});

describe("clientKey", () => {
  it("keeps IPv4, unwraps IPv4-mapped IPv6 and groups IPv6 by /64", () => {
    expect(clientKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8:1:2:1::1")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey(undefined)).toBe("unknown");
    expect(clientKey("")).toBe("unknown");
    expect(clientKey("fe80::1%eth0")).toBe("fe80::1%eth0");
  });
});

/** An app that limits to one request per window and answers who the limiter saw. */
function limitedApp(trustProxy: number | false) {
  const app = express();
  app.set("trust proxy", trustProxy);
  const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, now: clock().now });
  app.get(
    "/ip",
    rateLimitMiddleware(limiter, undefined),
    (req, res) => void res.json({ ip: req.ip }),
  );
  app.use(errorHandler(silentLogger));
  return app;
}

describe("rate limit and proxies (Express `trust proxy`, https://expressjs.com/en/guide/behind-proxies.html)", () => {
  it("with trust proxy off, a forged X-Forwarded-For does not change the key", async () => {
    const app = limitedApp(false);
    const first = await request(app).get("/ip").set("X-Forwarded-For", "9.9.9.1");
    expect(first.status).toBe(200);
    // Same socket, a different forged address: still the same key, so still limited.
    const second = await request(app).get("/ip").set("X-Forwarded-For", "9.9.9.2");
    expect(second.status).toBe(429);
    expect(second.headers["retry-after"]).toBeDefined();
    expect(second.body.error.code).toBe("rate_limited");
    // and req.ip is the socket address, not the header
    expect(first.body.ip).not.toBe("9.9.9.1");
  });

  it("with a hop count of 1, the address one hop from the front is used and the left of X-Forwarded-For is ignored", async () => {
    const app = limitedApp(1);
    // The proxy appends the real client (203.0.113.5); the client forged the part to its left.
    const a = await request(app).get("/ip").set("X-Forwarded-For", "6.6.6.6, 203.0.113.5");
    expect(a.status).toBe(200);
    expect(a.body.ip).toBe("203.0.113.5");
    // Another forged left part, same real client: same key, limited.
    const b = await request(app).get("/ip").set("X-Forwarded-For", "7.7.7.7, 203.0.113.5");
    expect(b.status).toBe(429);
    // A different real client has its own count.
    const c = await request(app).get("/ip").set("X-Forwarded-For", "6.6.6.6, 203.0.113.77");
    expect(c.status).toBe(200);
    expect(c.body.ip).toBe("203.0.113.77");
  });

  it("enforceRateLimit throws a 429 ApiError with Retry-After", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 5000, now: clock().now });
    const req = { ip: "198.51.100.1", headers: {} };
    enforceRateLimit(limiter, req, undefined);
    expect(() => enforceRateLimit(limiter, req, undefined)).toThrowError(
      expect.objectContaining({
        code: "rate_limited",
        status: 429,
        headers: { "Retry-After": "5" },
      }),
    );
  });
});

describe("visitorAddress (the per-visitor key behind the web proxy, P1-12)", () => {
  const secret = randomBytes(36).toString("base64url");
  const req = (headers: Record<string, string | string[]>, ip = "10.0.0.1") => ({ ip, headers });

  it("uses the address Express reports unless the proxy secret matches", () => {
    expect(visitorAddress(req({}), secret)).toBe("10.0.0.1");
    expect(visitorAddress(req({ [CLIENT_IP_HEADER]: "203.0.113.5" }), secret)).toBe("10.0.0.1");
    expect(
      visitorAddress(
        req({ [CLIENT_IP_HEADER]: "203.0.113.5", [PROXY_SECRET_HEADER]: "wrong" }),
        secret,
      ),
    ).toBe("10.0.0.1");
    expect(
      visitorAddress(
        req({ [CLIENT_IP_HEADER]: "203.0.113.5", [PROXY_SECRET_HEADER]: `${secret}x` }),
        secret,
      ),
    ).toBe("10.0.0.1");
    expect(
      visitorAddress(
        req({ [CLIENT_IP_HEADER]: "203.0.113.5", [PROXY_SECRET_HEADER]: secret.slice(0, -1) }),
        secret,
      ),
    ).toBe("10.0.0.1");
  });

  it("uses x-ps-client-ip only when the secret matches", () => {
    const ok = { [PROXY_SECRET_HEADER]: secret };
    expect(visitorAddress(req({ ...ok, [CLIENT_IP_HEADER]: "203.0.113.5" }), secret)).toBe(
      "203.0.113.5",
    );
    expect(visitorAddress(req({ ...ok, [CLIENT_IP_HEADER]: "2001:db8::7" }), secret)).toBe(
      "2001:db8::7",
    );
  });

  it("falls back to req.ip for a missing, repeated or malformed address", () => {
    const ok = { [PROXY_SECRET_HEADER]: secret };
    for (const bad of [
      undefined,
      ["203.0.113.5", "203.0.113.6"],
      "203.0.113.5, 203.0.113.6",
      "not-an-ip",
      "",
      "203.0.113.5 ",
      `${"1".repeat(60)}`,
      "<script>",
    ]) {
      const headers: Record<string, string | string[]> = { ...ok };
      if (bad !== undefined) headers[CLIENT_IP_HEADER] = bad;
      expect(visitorAddress(req(headers), secret), String(bad)).toBe("10.0.0.1");
    }
  });

  it("ignores both headers when no secret is configured (or it is empty)", () => {
    const headers = { [PROXY_SECRET_HEADER]: "", [CLIENT_IP_HEADER]: "203.0.113.5" };
    expect(visitorAddress(req(headers), undefined)).toBe("10.0.0.1");
    expect(visitorAddress(req(headers), "")).toBe("10.0.0.1");
  });

  it("does not change what TRUST_PROXY does: the key stays Express's req.ip without the secret", async () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, now: clock().now });
    const app = express();
    app.set("trust proxy", 1);
    app.get(
      "/ip",
      rateLimitMiddleware(limiter, secret),
      (request_, res) => void res.json({ ip: request_.ip }),
    );
    app.use(errorHandler(silentLogger));
    const a = await request(app)
      .get("/ip")
      .set("X-Forwarded-For", "6.6.6.6, 203.0.113.5")
      .set(CLIENT_IP_HEADER, "198.51.100.1");
    expect(a.status).toBe(200);
    // Same address from the right of X-Forwarded-For, a different x-ps-client-ip and no secret: still limited.
    const b = await request(app)
      .get("/ip")
      .set("X-Forwarded-For", "7.7.7.7, 203.0.113.5")
      .set(CLIENT_IP_HEADER, "198.51.100.2");
    expect(b.status).toBe(429);
  });
});

describe("every named route limiter counts the visitor the proxy names (P1-12)", () => {
  const secret = randomBytes(36).toString("base64url");
  const limits = Object.fromEntries(
    Object.keys(ROUTE_LIMIT_DEFAULTS).map((name) => [name, { limit: 1, windowMs: 60_000 }]),
  );
  const routes: [string, string, string][] = [
    ["invitationPreview", "post", "/v1/invitations/preview"],
    ["invitationAccept", "post", "/v1/invitations/accept"],
    ["resetLinkCreate", "post", "/v1/members/some-user/reset-links"],
    ["resetLinkUse", "post", "/v1/reset-links/use"],
  ];

  it("covers every named limiter", () => {
    expect(routes.map(([name]) => name).sort()).toEqual(Object.keys(ROUTE_LIMIT_DEFAULTS).sort());
  });

  it.each(routes)("%s", async (_name, _method, path) => {
    const { app } = makeTestApp({ env: { PROXY_SHARED_SECRET: secret }, routeLimits: limits });
    const hit = (ip: string, given?: string) => {
      const req = request(app).post(path).send({}).set(CLIENT_IP_HEADER, ip);
      if (given !== undefined) req.set(PROXY_SECRET_HEADER, given);
      return req.then((res) => res.status);
    };
    // The first request of each visitor is never limited (it may fail for other reasons: no session, no database).
    expect(await hit("203.0.113.1", secret)).not.toBe(429);
    expect(await hit("203.0.113.1", secret)).toBe(429);
    expect(await hit("203.0.113.2", secret)).not.toBe(429);
    // x-ps-client-ip without the secret, or with a wrong one: counted as the one socket address, so only the first
    // such request has an allowance, whatever address it names.
    expect(await hit("198.51.100.1")).not.toBe(429);
    expect(await hit("198.51.100.2")).toBe(429);
    expect(await hit("198.51.100.3", "wrong")).toBe(429);
    // A visitor-supplied X-Forwarded-For changes nothing (TRUST_PROXY is off).
    const forged = await request(app)
      .post(path)
      .send({})
      .set("X-Forwarded-For", "192.0.2.77")
      .set(CLIENT_IP_HEADER, "192.0.2.78");
    expect(forged.status).toBe(429);
  });
});
