// The startup path (start.ts, server.ts): a bad configuration stops the process BEFORE any pool or listener exists
// (owner rule 7, ADR 0004 condition 2, ADR 0025 "Sign-up"). No database is needed: pools connect lazily.
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as compose from "./compose.js";
import { ConfigError } from "./config.js";
import { silentLogger } from "./logger.js";
import { runServer } from "./server.js";
import { startApi, type RunningApi } from "./start.js";
import { randomSecret, testEnv } from "./test-support/app.js";

const production = (overrides: Record<string, string | undefined> = {}) =>
  testEnv({
    PS_ENV: "production",
    BASE_URL: "https://api.example.test",
    TRUSTED_ORIGINS: "https://app.example.test",
    SIGNUP_MODE: "invitation",
    ...overrides,
  });

const running: RunningApi[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map((api) => api.stop()));
});

describe("startApi refuses a configuration that must never run", () => {
  const cases: [string, Record<string, string | undefined>, RegExp][] = [
    [
      "production with open sign-up",
      production({ SIGNUP_MODE: "open" }),
      /SIGNUP_MODE=open is not allowed/,
    ],
    [
      "a secret shorter than 32 bytes",
      production({ BETTER_AUTH_SECRET: "a-secret-of-31-characters-xxxxx" }),
      /32 bytes/,
    ],
    [
      "a missing secret",
      production({ BETTER_AUTH_SECRET: undefined }),
      /BETTER_AUTH_SECRET is required/,
    ],
    [
      "empty trusted origins in production",
      production({ TRUSTED_ORIGINS: "" }),
      /TRUSTED_ORIGINS must not be empty/,
    ],
    [
      "a non-https base URL in production",
      production({ BASE_URL: "http://api.example.test" }),
      /BASE_URL must be https/,
    ],
    ["no PS_ENV at all", testEnv({ PS_ENV: undefined }), /PS_ENV/],
  ];

  it.each(cases)("%s", async (_label, env, message) => {
    const spy = vi.spyOn(compose, "composeApp");
    await expect(startApi(env, { logger: silentLogger, port: 0 })).rejects.toThrow(ConfigError);
    await expect(startApi(env, { logger: silentLogger, port: 0 })).rejects.toThrow(message);
    expect(spy).not.toHaveBeenCalled(); // no pool, no Better Auth, no listener
  });

  it("never prints the secret or a database password in the refusal", async () => {
    const secret = randomSecret();
    const env = production({ SIGNUP_MODE: "open", BETTER_AUTH_SECRET: secret });
    const error = await startApi(env, { logger: silentLogger, port: 0 }).catch((e: unknown) => e);
    expect(String(error)).not.toContain(secret);
    expect(String(error)).not.toContain("app-pass");
    expect(String(error)).not.toContain("auth-pass");
  });

  it("a forgotten SIGNUP_MODE is invitation, never open", async () => {
    const api = await startApi(production({ SIGNUP_MODE: undefined }), {
      logger: silentLogger,
      port: 0,
    });
    running.push(api);
    expect(api.config.signupMode).toBe("invitation");
  });
});

describe("runServer (what `node dist/server.js` does)", () => {
  it("prints the problem and returns null for production with open sign-up", async () => {
    const lines: string[] = [];
    const result = await runServer(production({ SIGNUP_MODE: "open" }), {
      err: (l) => void lines.push(l),
    });
    expect(result).toBeNull();
    expect(lines.join("\n")).toContain("SIGNUP_MODE=open is not allowed when PS_ENV=production");
  });

  it("reports an unexpected failure by name only, with no message that could hold a host or a user", async () => {
    vi.spyOn(compose, "composeApp").mockImplementation(() => {
      throw new Error("connect ECONNREFUSED postgres://app:hunter2@db.example.test:5432/x");
    });
    const lines: string[] = [];
    const result = await runServer(testEnv(), { err: (l) => void lines.push(l) });
    expect(result).toBeNull();
    expect(lines.join("\n")).toBe("The API could not start (Error)");
  });
});

describe("a valid configuration starts and serves", () => {
  it("answers the health check and keeps Better Auth's own /ok closed", async () => {
    const api = await startApi(testEnv({ SIGNUP_MODE: "open" }), { logger: silentLogger, port: 0 });
    running.push(api);
    expect((await request(api.server).get("/v1/health")).body).toEqual({ status: "ok" });
    expect((await request(api.server).get("/v1/auth/ok")).status).toBe(404);
  });
});
