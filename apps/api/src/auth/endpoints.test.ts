// The endpoint allowlist test (ADR 0025 "Routes are declared"; task P1-06). It enumerates the endpoints that the
// INSTALLED Better Auth really registers on its HTTP router for OUR configuration and compares them with lists written
// out again in this file. So a library upgrade, or an option change, that opens a new endpoint (a changed email, a
// deleted user, a social sign-in, a reset link anyone can ask for) fails here until a person decides on it.
// The lists below are deliberately not imported from endpoints.ts.
import { createAuthDatabase } from "@partnersync/db";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { silentLogger } from "../logger.js";
import { makeTestApp, testConfig } from "../test-support/app.js";
import { buildAuthOptions, createAuth, type PartnerSyncAuth } from "./create-auth.js";
import { ALLOWED_AUTH_ENDPOINTS, DISABLED_AUTH_PATHS, isAllowedAuthRequest } from "./endpoints.js";
import { mountAuth } from "./mount.js";

/** What this API exposes over HTTP under /v1/auth. */
const ALLOWED = [
  "GET /get-session",
  "POST /change-password",
  "POST /sign-in/email",
  "POST /sign-out",
  "POST /sign-up/email",
];

/** Every endpoint better-auth 1.7.32 registers on its HTTP router (plugins: bearer only, which adds none). */
const EVERY_ROUTABLE_ENDPOINT_OF_1_7_32 = [
  "GET /account-info",
  "GET /callback/:id",
  "GET /delete-user/callback",
  "GET /error",
  "GET /get-session",
  "GET /list-accounts",
  "GET /list-sessions",
  "GET /ok",
  "GET /reset-password/:token",
  "GET /verify-email",
  "POST /callback/:id",
  "POST /change-email",
  "POST /change-password",
  "POST /delete-user",
  "POST /get-access-token",
  "POST /get-session",
  "POST /link-social",
  "POST /refresh-token",
  "POST /request-password-reset",
  "POST /reset-password",
  "POST /revoke-other-sessions",
  "POST /revoke-session",
  "POST /revoke-sessions",
  "POST /send-verification-email",
  "POST /sign-in/email",
  "POST /sign-in/social",
  "POST /sign-out",
  "POST /sign-up/email",
  "POST /unlink-account",
  "POST /update-session",
  "POST /update-user",
  "POST /verify-password",
];

/**
 * Endpoints a string in `disabledPaths` cannot close: a path with a parameter, and POST /get-session, which shares its
 * path with the allowed GET (Better Auth answers it 405 itself while `deferSessionRefresh` is off; the mount closes it).
 */
const CLOSED_BY_THE_MOUNT_ONLY = [
  "GET /callback/:id",
  "POST /callback/:id",
  "GET /reset-password/:token",
  "POST /get-session",
];

interface EndpointLike {
  path?: string;
  options?: { method?: string | string[]; metadata?: { SERVER_ONLY?: boolean } };
}

function routableEndpoints(auth: PartnerSyncAuth): string[] {
  const out: string[] = [];
  for (const endpoint of Object.values(auth.api) as unknown as EndpointLike[]) {
    if (endpoint.path === undefined || endpoint.options?.metadata?.SERVER_ONLY === true) continue;
    for (const method of [endpoint.options?.method ?? "*"].flat())
      out.push(`${method} ${endpoint.path}`);
  }
  return out.sort();
}

const database = createAuthDatabase({ connectionString: "postgres://x:y@127.0.0.1:1/none" });
const config = testConfig();
const auth = createAuth({
  config,
  dialect: database.dialect,
  invitationCheck: async () => false,
  logger: silentLogger,
});
afterAll(() => database.end());

describe("the Better Auth endpoints reachable over HTTP", () => {
  it("are exactly the 1.7.32 set: a library or option change that adds one fails here", () => {
    expect(routableEndpoints(auth)).toEqual([...EVERY_ROUTABLE_ENDPOINT_OF_1_7_32].sort());
  });

  it("the allowlist of the code equals the allowlist of this test", () => {
    expect(ALLOWED_AUTH_ENDPOINTS.map((e) => `${e.method} ${e.path}`).sort()).toEqual(
      [...ALLOWED].sort(),
    );
    for (const entry of ALLOWED_AUTH_ENDPOINTS) {
      expect(["public", "session"]).toContain(entry.auth); // every exposed endpoint is marked
      expect(isAllowedAuthRequest(entry.method, entry.path)).toBe(true);
    }
  });

  it("every other endpoint is closed: in disabledPaths, or (with a parameter) by the mount", () => {
    const options = buildAuthOptions({
      config,
      dialect: database.dialect,
      invitationCheck: async () => false,
      logger: silentLogger,
    });
    const disabled = new Set(options.disabledPaths ?? []);
    expect([...disabled].sort()).toEqual([...DISABLED_AUTH_PATHS].sort());
    for (const endpoint of EVERY_ROUTABLE_ENDPOINT_OF_1_7_32) {
      if (ALLOWED.includes(endpoint)) continue;
      const path = endpoint.slice(endpoint.indexOf(" ") + 1);
      if (CLOSED_BY_THE_MOUNT_ONLY.includes(endpoint)) {
        expect(path.includes(":") || ALLOWED.includes(`GET ${path}`)).toBe(true);
      } else {
        expect(disabled.has(path), `${endpoint} is neither allowed nor in disabledPaths`).toBe(
          true,
        );
      }
    }
    for (const entry of ALLOWED) {
      expect(disabled.has(entry.slice(entry.indexOf(" ") + 1))).toBe(false);
    }
    // ADR 0004 condition 3
    expect(disabled.has("/request-password-reset")).toBe(true);
    expect(disabled.has("/reset-password")).toBe(true);
  });

  it("Better Auth itself answers 404 on every disabled path, even without the mount in front", async () => {
    for (const path of DISABLED_AUTH_PATHS) {
      for (const method of ["GET", "POST"]) {
        const res = await auth.handler(
          new Request(`http://localhost:4000/v1/auth${path}`, { method }),
        );
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
  });
});

describe("the mount lets through only the allowlisted requests", () => {
  const { app } = makeTestApp({
    extraRoutes: [],
    mountBeforeBody: (expressApp) => mountAuth(expressApp, { auth, config, logger: silentLogger }),
  });

  const closed = EVERY_ROUTABLE_ENDPOINT_OF_1_7_32.filter((e) => !ALLOWED.includes(e));

  it.each(closed)("%s answers the generic 404 in the contract error shape", async (entry) => {
    const [method = "GET", path = ""] = entry.split(" ");
    const res = await request(app)[method === "GET" ? "get" : "post"](
      `/v1/auth${path.replace(":id", "google").replace(":token", "x")}`,
    );
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe("not_found");
  });

  it.each([
    ["trailing slash", "post", "/v1/auth/sign-in/email/"],
    ["upper case", "post", "/v1/auth/Sign-In/Email"],
    ["upper case prefix", "post", "/V1/AUTH/sign-in/email"],
    ["double slash", "post", "/v1/auth//sign-in/email"],
    ["dot segment", "post", "/v1/auth/./sign-in/email"],
    ["encoded slash", "post", "/v1/auth/sign-in%2Femail"],
    ["encoded letter", "post", "/v1/auth/sign-%69n/email"],
    ["extra segment", "post", "/v1/auth/sign-in/email/extra"],
    ["prefix only", "post", "/v1/auth/"],
    ["other method on a POST route", "get", "/v1/auth/sign-in/email"],
    ["POST on get-session", "post", "/v1/auth/get-session"],
    ["PUT", "put", "/v1/auth/sign-out"],
    ["DELETE", "delete", "/v1/auth/sign-out"],
    ["OPTIONS", "options", "/v1/auth/sign-out"],
  ] as const)("a variant is closed too: %s", async (_label, method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(404);
    expect((res.body as { error?: { code: string } }).error?.code).toBe("not_found");
  });
});
