// The same-origin API proxy against a fake upstream (a real local HTTP server). No browser, no database, no real API.
// Everything is synthetic; tokens, cookies and secrets are made at run time.
import { randomBytes } from "node:crypto";
import { errorBodySchema, CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProxyLogger } from "../log";
import {
  randomSecret,
  startFakeUpstream,
  testWebConfig,
  WEB_ORIGIN,
  type FakeUpstream,
} from "../../test-support/fake-upstream";
import { createApiProxy, type ApiProxyOptions } from "./proxy";

let upstream: FakeUpstream;
beforeAll(async () => {
  upstream = await startFakeUpstream();
});
afterAll(async () => {
  await upstream.close();
});
beforeEach(() => {
  upstream.received.length = 0;
  upstream.reply = () => ({});
});

const token = () => randomBytes(32).toString("base64url");
const USER_ID = "user_abc-123";
const UUID = "0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60";

interface Call {
  headers?: Record<string, string>;
  body?: string | undefined;
}

function build(
  options: Partial<ApiProxyOptions> = {},
  env: Record<string, string | undefined> = {},
) {
  const lines: string[] = [];
  const config = testWebConfig(upstream.origin, env);
  const proxy = createApiProxy({
    config,
    logger: createProxyLogger((line) => lines.push(line)),
    socketStamped: false,
    ...options,
  });
  const call = (method: string, path: string, init: Call = {}) =>
    proxy(
      new Request(`http://localhost:3000${path}`, {
        method,
        headers: init.headers ?? {},
        ...(init.body !== undefined ? { body: init.body } : {}),
      }),
    );
  return { proxy, call, config, lines, log: () => lines.join("\n") };
}

const SAME_SITE = { origin: WEB_ORIGIN, "sec-fetch-site": "same-origin" };
const JSON_HEADERS = { ...SAME_SITE, "content-type": "application/json" };

const jsonBody = async (response: Response) => JSON.parse(await response.text()) as unknown;

describe("the allowlist", () => {
  const allowed: [string, string, string, Record<string, string>?][] = [
    ["POST", "/api/v1/auth/sign-up/email", "/v1/auth/sign-up/email"],
    ["POST", "/api/v1/auth/sign-in/email", "/v1/auth/sign-in/email"],
    ["POST", "/api/v1/auth/sign-out", "/v1/auth/sign-out"],
    ["GET", "/api/v1/auth/get-session", "/v1/auth/get-session"],
    ["POST", "/api/v1/auth/change-password", "/v1/auth/change-password"],
    ["GET", "/api/v1/me", "/v1/me"],
    ["GET", "/api/v1/organizations", "/v1/organizations"],
    ["GET", "/api/v1/organization", "/v1/organization"],
    ["GET", "/api/v1/members", "/v1/members"],
    ["PATCH", `/api/v1/members/${USER_ID}`, `/v1/members/${USER_ID}`],
    ["DELETE", `/api/v1/members/${USER_ID}`, `/v1/members/${USER_ID}`],
    ["POST", `/api/v1/members/${USER_ID}/reset-links`, `/v1/members/${USER_ID}/reset-links`],
    ["POST", "/api/v1/invitations", "/v1/invitations"],
    ["GET", "/api/v1/invitations", "/v1/invitations"],
    [
      "GET",
      "/api/v1/invitations?limit=20&cursor=abc_DEF-1",
      "/v1/invitations?limit=20&cursor=abc_DEF-1",
    ],
    ["POST", `/api/v1/invitations/${UUID}/revoke`, `/v1/invitations/${UUID}/revoke`],
    ["POST", "/api/v1/invitations/preview", "/v1/invitations/preview"],
    ["POST", "/api/v1/invitations/accept", "/v1/invitations/accept"],
    ["POST", "/api/v1/reset-links/use", "/v1/reset-links/use"],
    ["GET", "/api/v1/audit-log", "/v1/audit-log"],
    [
      "GET",
      "/api/v1/audit-log?limit=50&cursor=abc&action=member.removed&entityType=membership",
      "/v1/audit-log?limit=50&cursor=abc&action=member.removed&entityType=membership",
    ],
  ];

  it.each(allowed)(
    "forwards %s %s to the one fixed upstream path",
    async (method, path, wanted) => {
      const { call } = build();
      const response = await call(method, path, {
        headers: JSON_HEADERS,
        ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
      });
      expect(response.status).toBe(200);
      expect(upstream.received).toHaveLength(1);
      expect(upstream.received[0]?.method).toBe(method);
      expect(upstream.received[0]?.url).toBe(wanted);
    },
  );

  it("covers exactly the 19 pairs of the web's calls (a change here is a decision)", () => {
    const pairs = new Set(allowed.map(([m, p]) => `${m} ${p.split("?")[0]}`));
    expect(pairs.size).toBe(19);
  });

  const refused: [string, string, string][] = [
    ["GET", "/api/v1/health", "health"],
    ["GET", "/api/v1/openapi.json", "openapi"],
    ["GET", "/api/v1/auth/reset-password/sometoken", "the blocked reset GET"],
    ["POST", "/api/v1/auth/request-password-reset", "Better Auth reset request"],
    ["POST", "/api/v1/auth/reset-password", "Better Auth reset"],
    ["POST", "/api/v1/auth/change-email", "change email"],
    ["GET", "/api/v1/auth/list-sessions", "list sessions"],
    ["POST", "/api/v1/auth/revoke-sessions", "revoke sessions"],
    ["GET", "/api/v1/auth/sign-in/email", "wrong method on sign-in"],
    ["PUT", "/api/v1/me", "PUT"],
    ["DELETE", "/api/v1/organizations", "DELETE on a read"],
    ["PATCH", "/api/v1/members", "PATCH on the collection"],
    ["GET", `/api/v1/members/${USER_ID}`, "GET on a member"],
    ["POST", "/api/v1/members", "POST on the collection"],
    ["HEAD", "/api/v1/me", "HEAD"],
    ["OPTIONS", "/api/v1/me", "OPTIONS"],
    ["GET", "/api/v1", "no path"],
    ["GET", "/api/v1/", "empty path"],
    ["GET", "/api/v2/me", "another version"],
    ["GET", "/api/me", "no version"],
    ["GET", "/v1/me", "not under /api"],
    ["GET", "/api/v1/me/", "trailing slash"],
    ["GET", "/api/v1//me", "double slash"],
    ["GET", "/api/v1/ME", "case"],
    ["GET", "/api/v1/me.json", "extension"],
    ["PATCH", "/api/v1/members/a.b", "dot in an id"],
    ["PATCH", "/api/v1/members/a%2Fb", "encoded slash"],
    ["PATCH", "/api/v1/members/a%2fb/reset-links", "encoded slash, lower case"],
    ["PATCH", "/api/v1/members/a%5Cb", "encoded backslash"],
    ["PATCH", "/api/v1/members/a%00b", "encoded NUL"],
    ["PATCH", "/api/v1/members/%C3%A9", "non-ASCII"],
    ["PATCH", "/api/v1/members/a%20b", "space"],
    ["PATCH", `/api/v1/members/${"a".repeat(201)}`, "an id of 201 characters"],
    ["GET", "/api/v1/members/../health", "dot-dot (normalised away by the URL parser)"],
    ["GET", "/api/v1/members/%2e%2e/health", "encoded dot-dot"],
    ["GET", "/api/v1/auth/../health", "dot-dot out of auth"],
    ["POST", `/api/v1/invitations/${UUID.toUpperCase()}/revoke`, "an upper-case id"],
    ["POST", "/api/v1/invitations/not-a-uuid/revoke", "an invitation id that is not a UUID"],
    ["POST", "/api/v1/invitations/preview/extra", "extra segment"],
  ];

  it.each(refused)(
    "refuses %s %s (%s) with the contract 404 and never calls the API",
    async (method, path) => {
      const { call } = build();
      const response = await call(method, path, { headers: JSON_HEADERS });
      expect(response.status).toBe(404);
      expect(errorBodySchema.safeParse(await jsonBody(response)).success).toBe(true);
      expect(upstream.received).toHaveLength(0);
    },
  );

  it.each([
    ["GET", "/api/v1/me?x=1", "a query on a route that takes none"],
    ["GET", "/api/v1/auth/get-session?disableCookieCache=true", "a query on get-session"],
    ["POST", "/api/v1/invitations/accept?token=abc", "a token in the query"],
    ["GET", "/api/v1/invitations?evil=1", "an unknown key"],
    ["GET", "/api/v1/invitations?limit=1&limit=2", "a repeated key"],
    ["GET", "/api/v1/invitations?limit=abc", "a non-numeric limit"],
    ["GET", "/api/v1/invitations?limit=1234", "a limit of four digits"],
    ["GET", "/api/v1/invitations?cursor=a%2Fb", "a cursor with a slash"],
    ["GET", `/api/v1/invitations?cursor=${"a".repeat(201)}`, "a long cursor"],
    ["GET", "/api/v1/audit-log?action=Member.Removed", "an action with capitals"],
    ["GET", "/api/v1/audit-log?entityType=a%20b", "an entity type with a space"],
  ])("refuses %s %s (%s) with 400 and never calls the API", async (method, path) => {
    const { call } = build();
    const response = await call(method, path, { headers: JSON_HEADERS });
    expect(response.status).toBe(400);
    expect(upstream.received).toHaveLength(0);
  });

  it("builds the upstream URL from the configured base only, whatever host the request names", async () => {
    const { proxy } = build();
    const response = await proxy(
      new Request("http://evil.example.test:9999/api/v1/me", {
        headers: { host: "evil.example.test", "x-forwarded-host": "evil.example.test" },
      }),
    );
    expect(response.status).toBe(200);
    expect(upstream.received[0]?.headers["host"]).toBe(new URL(upstream.origin).host);
  });
});

describe("request headers", () => {
  it("sends only the allowlisted headers, with fixed values where the proxy owns them", async () => {
    const { call } = build();
    const cookie = `better-auth.session_token=${token()}`;
    await call("GET", "/api/v1/members", {
      headers: {
        ...SAME_SITE,
        cookie,
        "x-organization-id": UUID,
        accept: "text/html",
        "accept-language": "xx",
        "user-agent": "evil-agent",
        authorization: `Bearer ${token()}`,
        "proxy-authorization": "Basic abc",
        "x-forwarded-for": "9.9.9.9",
        "x-forwarded-host": "evil.example.test",
        "x-forwarded-proto": "http",
        forwarded: "for=9.9.9.9",
        "x-real-ip": "9.9.9.9",
        "x-http-method-override": "DELETE",
        "x-request-id": "attacker-chosen-id",
        referer: "https://evil.example.test/page",
        "set-auth-token": token(),
        "x-evil": "1",
      },
    });
    const seen = upstream.received[0]?.headers ?? {};
    expect(seen["cookie"]).toBe(cookie);
    expect(seen["x-organization-id"]).toBe(UUID);
    expect(seen["accept"]).toBe("application/json");
    expect(seen["user-agent"]).toBe("partnersync-web-proxy");
    expect(seen["origin"]).toBe(WEB_ORIGIN);
    for (const dropped of [
      "authorization",
      "proxy-authorization",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "forwarded",
      "x-real-ip",
      "x-http-method-override",
      "referer",
      "set-auth-token",
      "x-evil",
      "accept-language-xx",
    ]) {
      expect(seen[dropped], dropped).toBeUndefined();
    }
    expect(seen["x-request-id"]).not.toBe("attacker-chosen-id");
    expect(seen["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("the organisation header must look like an id; anything else is dropped (the API then answers 400)", async () => {
    const { call } = build();
    for (const bad of ["a b", "x".repeat(65), "a;b", "../x"]) {
      await call("GET", "/api/v1/members", { headers: { ...SAME_SITE, "x-organization-id": bad } });
    }
    expect(upstream.received.map((r) => r.headers["x-organization-id"])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("x-invitation-token goes to sign-up only, and only when it looks like a token", async () => {
    const { call } = build();
    const good = token();
    await call("POST", "/api/v1/auth/sign-up/email", {
      headers: { ...JSON_HEADERS, "x-invitation-token": good },
      body: "{}",
    });
    await call("POST", "/api/v1/auth/sign-up/email", {
      headers: { ...JSON_HEADERS, "x-invitation-token": "bad token;" },
      body: "{}",
    });
    await call("POST", "/api/v1/auth/sign-in/email", {
      headers: { ...JSON_HEADERS, "x-invitation-token": good },
      body: "{}",
    });
    expect(upstream.received.map((r) => r.headers["x-invitation-token"])).toEqual([
      good,
      undefined,
      undefined,
    ]);
  });

  it("forwards the Origin the web is configured with, never another (a GET with a foreign Origin sends none)", async () => {
    const { call } = build();
    await call("GET", "/api/v1/me", { headers: { origin: "https://evil.example.test" } });
    await call("GET", "/api/v1/me", { headers: { origin: WEB_ORIGIN } });
    expect(upstream.received.map((r) => r.headers["origin"])).toEqual([undefined, WEB_ORIGIN]);
  });

  it("sends a fixed JSON content type, whatever parameters the browser added", async () => {
    const { call } = build();
    await call("POST", "/api/v1/auth/sign-in/email", {
      headers: { ...SAME_SITE, "content-type": "application/json; charset=utf-16" },
      body: '{"a":1}',
    });
    expect(upstream.received[0]?.headers["content-type"]).toBe("application/json");
    expect(upstream.received[0]?.body).toBe('{"a":1}');
  });
});

describe("response headers", () => {
  it("copies only content-type, retry-after (a number) and set-cookie, and adds the security headers", async () => {
    upstream.reply = () => ({
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "retry-after": "17",
        "set-auth-token": token(),
        location: "https://evil.example.test/",
        "access-control-allow-origin": "*",
        "www-authenticate": "Basic",
        server: "x",
        "x-powered-by": "x",
        "x-request-id": "upstream-id",
        link: "<https://evil.example.test/>; rel=preload",
      },
      body: JSON.stringify({ error: { code: "rate_limited", message: "m", requestId: "r" } }),
    });
    const { call } = build();
    const response = await call("POST", "/api/v1/auth/sign-in/email", {
      headers: JSON_HEADERS,
      body: "{}",
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    expect(response.headers.get("content-type")).toBe("application/json");
    for (const dropped of [
      "set-auth-token",
      "location",
      "access-control-allow-origin",
      "www-authenticate",
      "server",
      "x-powered-by",
      "link",
    ]) {
      expect(response.headers.get(dropped), dropped).toBeNull();
    }
    expect(response.headers.get("x-request-id")).not.toBe("upstream-id");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  });

  it("a Retry-After that is not a plain number is dropped", async () => {
    upstream.reply = () => ({
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT",
      },
      body: "{}",
    });
    const { call } = build();
    const response = await call("POST", "/api/v1/invitations/preview", {
      headers: JSON_HEADERS,
      body: "{}",
    });
    expect(response.headers.get("retry-after")).toBeNull();
  });

  it("passes an API error through unchanged: status and body (the proxy decides nothing)", async () => {
    const error = { error: { code: "last_admin", message: "m", requestId: "abc12345" } };
    upstream.reply = () => ({
      status: 409,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(error),
    });
    const { call } = build();
    const response = await call("DELETE", `/api/v1/members/${USER_ID}`, { headers: SAME_SITE });
    expect(response.status).toBe(409);
    expect(await jsonBody(response)).toEqual(error);
  });

  it("an empty 204 stays empty", async () => {
    upstream.reply = () => ({ status: 204, headers: {}, body: "" });
    const { call } = build();
    const response = await call("DELETE", `/api/v1/members/${USER_ID}`, { headers: SAME_SITE });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });
});

describe("cookies", () => {
  const session = () => `better-auth.session_token=${token()}`;

  it("passes the session cookie through; the browser keeps it for the web origin", async () => {
    const value = session();
    upstream.reply = () => ({
      headers: {
        "content-type": "application/json",
        "set-cookie": [`${value}; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`],
      },
    });
    const { call } = build();
    const response = await call("POST", "/api/v1/auth/sign-in/email", {
      headers: JSON_HEADERS,
      body: "{}",
    });
    expect(response.headers.getSetCookie()).toEqual([
      `${value}; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`,
    ]);
  });

  it("strips Domain, forces HttpOnly and SameSite=Lax, and never passes SameSite=None or unknown attributes", async () => {
    const value = session();
    upstream.reply = () => ({
      headers: {
        "content-type": "application/json",
        "set-cookie": [
          `${value}; Domain=.evil.example.test; Path=/x; SameSite=None; Priority=High; Partitioned`,
        ],
      },
    });
    const { call } = build();
    const response = await call("POST", "/api/v1/auth/sign-in/email", {
      headers: JSON_HEADERS,
      body: "{}",
    });
    const [line] = response.headers.getSetCookie();
    expect(line).toBe(`${value}; Path=/x; HttpOnly; SameSite=Lax`);
    expect(line).not.toMatch(/domain/i);
  });

  it("adds Secure in production, and for the __Secure- and __Host- prefixes anywhere", async () => {
    const plain = `a=${token()}`;
    const prefixed = `__Secure-better-auth.session_token=${token()}`;
    upstream.reply = () => ({
      headers: { "content-type": "application/json", "set-cookie": [plain, prefixed] },
    });
    const signIn = (proxy: ReturnType<typeof build>) =>
      proxy.call("POST", "/api/v1/auth/sign-in/email", { headers: JSON_HEADERS, body: "{}" });

    const dev = await signIn(build());
    expect(dev.headers.getSetCookie()).toEqual([
      `${plain}; Path=/; HttpOnly; SameSite=Lax`,
      `${prefixed}; Path=/; HttpOnly; SameSite=Lax; Secure`,
    ]);

    // A production configuration needs an https API address; the call is sent to the fake upstream instead.
    const prod = await signIn(
      build(
        { fetchImpl: (_url, init) => fetch(`${upstream.origin}/v1/auth/sign-in/email`, init) },
        { PS_ENV: "production", API_BASE_URL: "https://api.example.test" },
      ),
    );
    expect(prod.headers.getSetCookie()).toEqual([
      `${plain}; Path=/; HttpOnly; SameSite=Lax; Secure`,
      `${prefixed}; Path=/; HttpOnly; SameSite=Lax; Secure`,
    ]);
  });

  it("drops a malformed Set-Cookie and says how many (a count, never the value)", async () => {
    upstream.reply = () => ({
      headers: {
        "content-type": "application/json",
        "set-cookie": ["=novalue", "bad name=x", session()],
      },
    });
    const { call, log } = build();
    const response = await call("POST", "/api/v1/auth/sign-in/email", {
      headers: JSON_HEADERS,
      body: "{}",
    });
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(log()).toContain("proxy.cookie_dropped");
    expect(log()).not.toContain("novalue");
  });

  it("forwards the browser's Cookie header to the API unchanged", async () => {
    const cookie = `${session()}; theme=dark`;
    const { call } = build();
    await call("GET", "/api/v1/me", { headers: { ...SAME_SITE, cookie } });
    expect(upstream.received[0]?.headers["cookie"]).toBe(cookie);
  });
});

describe("CSRF: where a request comes from", () => {
  const CHANGES: [string, string][] = [
    ["POST", "/api/v1/invitations"],
    ["PATCH", `/api/v1/members/${USER_ID}`],
    ["DELETE", `/api/v1/members/${USER_ID}`],
    ["POST", "/api/v1/auth/sign-out"],
  ];
  const body = (method: string) => (method === "POST" || method === "PATCH" ? "{}" : undefined);

  it.each(CHANGES)("%s %s without an Origin is refused", async (method, path) => {
    const { call } = build();
    const response = await call(method, path, {
      headers: { "content-type": "application/json" },
      body: body(method),
    });
    expect(response.status).toBe(403);
    expect(((await jsonBody(response)) as { error: { code: string } }).error.code).toBe(
      "origin_not_allowed",
    );
    expect(upstream.received).toHaveLength(0);
  });

  it.each(CHANGES)(
    "%s %s from another origin is refused (cross-site POST)",
    async (method, path) => {
      const { call } = build();
      for (const origin of [
        "https://evil.example.test",
        "null",
        `${WEB_ORIGIN}.evil.example.test`,
        `${WEB_ORIGIN}/`,
        "http://app.example.test",
        "https://app.example.test:8443",
        "https://sub.app.example.test",
      ]) {
        const response = await call(method, path, {
          headers: { origin, "content-type": "application/json" },
          body: body(method),
        });
        expect(response.status, origin).toBe(403);
      }
      expect(upstream.received).toHaveLength(0);
    },
  );

  it.each(CHANGES)(
    "%s %s is refused when the browser says the request is cross-site, even with the right Origin",
    async (method, path) => {
      const { call } = build();
      for (const site of ["cross-site", "same-site", "none", "bogus"]) {
        const response = await call(method, path, {
          headers: {
            origin: WEB_ORIGIN,
            "sec-fetch-site": site,
            "content-type": "application/json",
          },
          body: body(method),
        });
        expect(response.status, site).toBe(403);
      }
      expect(upstream.received).toHaveLength(0);
    },
  );

  it.each(CHANGES)(
    "%s %s with the right Origin and same-origin works, and also without Sec-Fetch-Site (a non-browser client)",
    async (method, path) => {
      const { call } = build();
      for (const site of ["same-origin", undefined]) {
        const response = await call(method, path, {
          headers: {
            origin: WEB_ORIGIN,
            ...(site !== undefined ? { "sec-fetch-site": site } : {}),
            "content-type": "application/json",
          },
          body: body(method),
        });
        expect(response.status).toBe(200);
      }
      expect(upstream.received).toHaveLength(2);
      expect(upstream.received.every((r) => r.headers["origin"] === WEB_ORIGIN)).toBe(true);
    },
  );

  it("a GET from another site is refused, a user's own navigation (none) and same-origin are allowed", async () => {
    const { call } = build();
    expect(
      (await call("GET", "/api/v1/me", { headers: { "sec-fetch-site": "cross-site" } })).status,
    ).toBe(403);
    expect(
      (await call("GET", "/api/v1/me", { headers: { "sec-fetch-site": "same-site" } })).status,
    ).toBe(403);
    expect(
      (await call("GET", "/api/v1/me", { headers: { "sec-fetch-site": "none" } })).status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/v1/me", { headers: { "sec-fetch-site": "same-origin" } })).status,
    ).toBe(200);
    expect((await call("GET", "/api/v1/me")).status).toBe(200);
  });
});

describe("redirects are never followed or passed on", () => {
  it.each([301, 302, 303, 307, 308])(
    "an upstream %i becomes a 502 with no Location, and no second request is made",
    async (status) => {
      upstream.reply = (received) =>
        received.url === "/v1/me"
          ? {
              status,
              headers: {
                location: `${upstream.origin}/v1/organizations`,
                "content-type": "application/json",
              },
              body: "{}",
            }
          : {};
      const { call } = build();
      const response = await call("GET", "/api/v1/me", { headers: SAME_SITE });
      expect(response.status).toBe(502);
      expect(response.headers.get("location")).toBeNull();
      expect(upstream.received).toHaveLength(1);
      expect(errorBodySchema.safeParse(await jsonBody(response)).success).toBe(true);
    },
  );
});

describe("the body", () => {
  it("refuses a body over the limit by its declared length, before reading it", async () => {
    const { call } = build({ maxBodyBytes: 100 });
    const response = await call("POST", "/api/v1/invitations", {
      headers: { ...JSON_HEADERS, "content-length": "101" },
      body: JSON.stringify({ x: "y".repeat(200) }),
    });
    expect(response.status).toBe(413);
    expect(upstream.received).toHaveLength(0);
  });

  it("refuses a streamed body over the limit even when no length is declared", async () => {
    const { proxy } = build({ maxBodyBytes: 100 });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i += 1) controller.enqueue(new TextEncoder().encode("x".repeat(40)));
        controller.close();
      },
    });
    const response = await proxy(
      new Request("http://localhost:3000/api/v1/invitations", {
        method: "POST",
        headers: JSON_HEADERS,
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(upstream.received).toHaveLength(0);
  });

  it("accepts a body exactly at the limit", async () => {
    const { call } = build({ maxBodyBytes: 20 });
    const response = await call("POST", "/api/v1/invitations", {
      headers: JSON_HEADERS,
      body: `{"a":"${"b".repeat(12)}"}`, // exactly 20 bytes
    });
    expect(response.status).toBe(200);
  });

  it("refuses a body that is not JSON", async () => {
    const { call } = build();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const response = await call("POST", "/api/v1/invitations", {
        headers: { ...SAME_SITE, "content-type": type },
        body: "a=b",
      });
      expect(response.status, type).toBe(400);
    }
    expect(upstream.received).toHaveLength(0);
  });

  it("sends no body for a GET or DELETE even if the browser attached one, and none for an empty POST", async () => {
    const { call } = build();
    await call("DELETE", `/api/v1/members/${USER_ID}`, {
      headers: JSON_HEADERS,
      body: '{"x":1}',
    }).catch(() => undefined);
    await call("POST", "/api/v1/auth/sign-out", { headers: SAME_SITE });
    expect(upstream.received.every((r) => r.body === "")).toBe(true);
  });
});

describe("failures of the upstream", () => {
  it("answers 504 in the contract shape when the API is too slow", async () => {
    upstream.reply = () => ({ delayMs: 400 });
    const { call, log } = build({ timeoutMs: 50 });
    const response = await call("GET", "/api/v1/me", { headers: SAME_SITE });
    expect(response.status).toBe(504);
    expect(errorBodySchema.safeParse(await jsonBody(response)).success).toBe(true);
    expect(log()).toContain("timeout");
  });

  it("answers 502 when the API is not reachable, without naming a host", async () => {
    const dead = await startFakeUpstream();
    const origin = dead.origin;
    await dead.close();
    const lines: string[] = [];
    const proxy = createApiProxy({
      config: testWebConfig(origin),
      logger: createProxyLogger((line) => lines.push(line)),
    });
    const response = await proxy(
      new Request("http://localhost:3000/api/v1/me", { headers: SAME_SITE }),
    );
    expect(response.status).toBe(502);
    const text = await response.text();
    for (const out of [text, lines.join("\n")]) {
      expect(out).not.toContain("127.0.0.1");
      expect(out).not.toContain(new URL(origin).port);
    }
  });

  it("answers 502 when the API sends something that is not JSON, or a body that is too large", async () => {
    const { call } = build({ maxResponseBytes: 50 });
    upstream.reply = () => ({
      headers: { "content-type": "text/html" },
      body: "<html>login</html>",
    });
    expect((await call("GET", "/api/v1/me", { headers: SAME_SITE })).status).toBe(502);
    upstream.reply = () => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: "y".repeat(100) }),
    });
    expect((await call("GET", "/api/v1/me", { headers: SAME_SITE })).status).toBe(502);
  });

  it("passes an upstream 500 through as the API's own answer", async () => {
    const error = {
      error: { code: "internal", message: "Something went wrong", requestId: "abc12345" },
    };
    upstream.reply = () => ({
      status: 500,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(error),
    });
    const { call } = build();
    const response = await call("GET", "/api/v1/me", { headers: SAME_SITE });
    expect(response.status).toBe(500);
    expect(await jsonBody(response)).toEqual(error);
  });

  it("every error the proxy makes is in the contract shape, with the request id in the header and the body", async () => {
    const { call } = build();
    const response = await call("GET", "/api/v1/health");
    const body = errorBodySchema.parse(await jsonBody(response));
    expect(body.error.requestId).toBe(response.headers.get("x-request-id"));
    expect(response.headers.get("content-type")).toBe("application/json");
  });
});

describe("the shared secret and the visitor's address (rate limits per visitor)", () => {
  it("sends the configured secret on every call and replaces whatever the visitor sent", async () => {
    const { call, config } = build();
    await call("GET", "/api/v1/me", {
      headers: {
        ...SAME_SITE,
        [PROXY_SECRET_HEADER]: "visitor-chosen",
        [CLIENT_IP_HEADER]: "8.8.8.8",
      },
    });
    expect(upstream.received[0]?.headers[PROXY_SECRET_HEADER]).toBe(config.proxySecret);
  });

  it("socket mode: the address comes from the stamp of server.mjs and only when the marker says it is genuine", async () => {
    const stamped = build({ socketStamped: true });
    await stamped.call("GET", "/api/v1/me", {
      headers: { ...SAME_SITE, "x-ps-socket-ip": "203.0.113.9", "x-forwarded-for": "9.9.9.9" },
    });
    expect(upstream.received[0]?.headers[CLIENT_IP_HEADER]).toBe("203.0.113.9");

    // Not running behind server.mjs: a visitor could have written the stamp, so it counts for nothing.
    const plain = build({ socketStamped: false });
    await plain.call("GET", "/api/v1/me", {
      headers: { ...SAME_SITE, "x-ps-socket-ip": "203.0.113.9", "x-forwarded-for": "9.9.9.9" },
    });
    expect(upstream.received[1]?.headers[CLIENT_IP_HEADER]).toBeUndefined();
  });

  it("header mode: only the configured header is read; X-Forwarded-For through the proxy changes nothing", async () => {
    const { call } = build({}, { CLIENT_IP_SOURCE: "header:x-edge-client" });
    await call("GET", "/api/v1/me", {
      headers: {
        ...SAME_SITE,
        "x-edge-client": "198.51.100.20",
        "x-forwarded-for": "9.9.9.9",
        "x-real-ip": "9.9.9.9",
        "x-ps-socket-ip": "9.9.9.9",
        [CLIENT_IP_HEADER]: "9.9.9.9",
      },
    });
    await call("GET", "/api/v1/me", {
      headers: { ...SAME_SITE, "x-forwarded-for": "9.9.9.9", [CLIENT_IP_HEADER]: "9.9.9.9" },
    });
    expect(upstream.received.map((r) => r.headers[CLIENT_IP_HEADER])).toEqual([
      "198.51.100.20",
      undefined,
    ]);
  });

  it("header mode: a value that is not one address is not sent", async () => {
    const { call } = build({}, { CLIENT_IP_SOURCE: "header:x-edge-client" });
    for (const bad of ["1.2.3.4, 5.6.7.8", "not-an-ip", "1.2.3.4:80", "[::1]", ""]) {
      await call("GET", "/api/v1/me", { headers: { ...SAME_SITE, "x-edge-client": bad } });
    }
    expect(upstream.received.every((r) => r.headers[CLIENT_IP_HEADER] === undefined)).toBe(true);
  });

  it("with no secret configured (local development) neither header is sent", async () => {
    const { call } = build({ socketStamped: true }, { PROXY_SHARED_SECRET: undefined });
    await call("GET", "/api/v1/me", { headers: { ...SAME_SITE, "x-ps-socket-ip": "203.0.113.9" } });
    expect(upstream.received[0]?.headers[PROXY_SECRET_HEADER]).toBeUndefined();
    expect(upstream.received[0]?.headers[CLIENT_IP_HEADER]).toBeUndefined();
  });

  it("the secret and the address never come back to the browser", async () => {
    const { call, config } = build({ socketStamped: true });
    const response = await call("GET", "/api/v1/me", {
      headers: { ...SAME_SITE, "x-ps-socket-ip": "203.0.113.9" },
    });
    const everything = JSON.stringify([...response.headers.entries()]) + (await response.text());
    expect(everything).not.toContain(config.proxySecret as string);
    expect(everything).not.toContain("203.0.113.9");
  });
});

describe("logging", () => {
  it("records method, route pattern, status, duration and request id, and nothing the visitor sent", async () => {
    const secret = randomSecret();
    const { call, log } = build({ socketStamped: true }, { PROXY_SHARED_SECRET: secret });
    const sessionToken = token();
    const password = `pw-${token()}`;
    const invitation = token();
    const email = `person${Math.floor(Math.random() * 1e6)}@example.test`;
    await call("POST", "/api/v1/auth/sign-up/email", {
      headers: {
        ...JSON_HEADERS,
        cookie: `better-auth.session_token=${sessionToken}`,
        authorization: `Bearer ${token()}`,
        "x-invitation-token": invitation,
        "x-ps-socket-ip": "203.0.113.77",
        "x-organization-id": UUID,
      },
      body: JSON.stringify({ name: "N", email, password }),
    });
    await call("PATCH", `/api/v1/members/${USER_ID}`, {
      headers: JSON_HEADERS,
      body: JSON.stringify({ role: "viewer" }),
    });
    await call("GET", `/api/v1/members/${token()}/secret-path`);
    await call("GET", `/api/v1/invitations?cursor=${token()}`, { headers: SAME_SITE });
    const text = log();
    expect(text).toContain("proxy.request");
    expect(text).toContain("POST /v1/auth/sign-up/email");
    expect(text).toContain("PATCH /v1/members/:userId");
    for (const value of [
      sessionToken,
      password,
      invitation,
      email,
      secret,
      "203.0.113.77",
      USER_ID,
    ]) {
      expect(text, value.slice(0, 6)).not.toContain(value);
    }
    expect(text).not.toMatch(/cookie|authorization/i);
  });

  it("scrubs a secret-looking value even if a field is added later (redact.ts)", async () => {
    const lines: string[] = [];
    const logger = createProxyLogger((line) => lines.push(line));
    const secret = token();
    logger.info("test", { note: `value ${secret} here`, cookie: "x", fine: 1 });
    expect(lines.join("")).not.toContain(secret);
    expect(lines.join("")).toContain('"fine":1');
  });
});
