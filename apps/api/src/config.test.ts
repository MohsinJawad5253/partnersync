import { describe, expect, it } from "vitest";
import { ConfigError, isRepetitive, loadConfig } from "./config.js";
import { randomSecret, testEnv } from "./test-support/app.js";

function refusal(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig", () => {
  it("reads a valid environment and applies defaults", () => {
    const config = loadConfig(testEnv({ TRUSTED_ORIGINS: undefined }));
    expect(config).toMatchObject({
      env: "test",
      port: 4000,
      signupMode: "invitation",
      trustProxy: false,
      logLevel: "info",
      trustedOrigins: [],
    });
  });

  it("normalises and de-duplicates trusted origins", () => {
    const config = loadConfig(
      testEnv({
        TRUSTED_ORIGINS: " https://a.example.test , http://localhost:3000,https://a.example.test ",
      }),
    );
    expect(config.trustedOrigins).toEqual(["https://a.example.test", "http://localhost:3000"]);
  });

  it.each([
    ["a path", "https://a.example.test/app"],
    ["a trailing slash", "https://a.example.test/"],
    ["a wildcard", "*"],
    ["a wildcard host", "https://*.example.test"],
    ["no scheme", "a.example.test"],
    ["a non-http scheme", "ftp://a.example.test"],
  ])("refuses a trusted origin with %s", (_label, origin) => {
    expect(
      refusal(testEnv({ TRUSTED_ORIGINS: `https://ok.example.test,${origin}` })).issues.join(),
    ).toContain("TRUSTED_ORIGINS");
  });

  it("refuses production with open sign-up", () => {
    const error = refusal(
      testEnv({ PS_ENV: "production", SIGNUP_MODE: "open", BASE_URL: "https://api.example.test" }),
    );
    expect(error.issues).toContain("SIGNUP_MODE=open is not allowed when PS_ENV=production");
  });

  it("allows open sign-up outside production", () => {
    expect(loadConfig(testEnv({ SIGNUP_MODE: "open" })).signupMode).toBe("open");
    expect(loadConfig(testEnv({ PS_ENV: "development", SIGNUP_MODE: "open" })).signupMode).toBe(
      "open",
    );
  });

  it("defaults sign-up to invitation, so a forgotten variable never opens it", () => {
    expect(
      loadConfig(
        testEnv({
          SIGNUP_MODE: undefined,
          PS_ENV: "production",
          BASE_URL: "https://api.example.test",
        }),
      ).signupMode,
    ).toBe("invitation");
  });

  it("refuses production with no trusted origins, or an http base URL", () => {
    const base = { PS_ENV: "production", BASE_URL: "https://api.example.test" };
    expect(refusal(testEnv({ ...base, TRUSTED_ORIGINS: "" })).issues.join()).toContain(
      "TRUSTED_ORIGINS must not be empty",
    );
    expect(
      refusal(testEnv({ PS_ENV: "production", BASE_URL: "http://api.example.test" })).issues.join(),
    ).toContain("BASE_URL must be https");
    expect(loadConfig(testEnv(base)).env).toBe("production");
  });

  it("requires PS_ENV, with no default", () => {
    expect(refusal(testEnv({ PS_ENV: undefined })).issues.join()).toContain("PS_ENV");
    expect(refusal(testEnv({ PS_ENV: "staging" })).issues.join()).toContain("PS_ENV");
  });

  it("refuses a missing or short secret", () => {
    expect(refusal(testEnv({ BETTER_AUTH_SECRET: undefined })).issues.join()).toContain(
      "BETTER_AUTH_SECRET",
    );
    expect(
      refusal(testEnv({ BETTER_AUTH_SECRET: "abcdefghij0123456789abcdefghi" })).issues.join(),
    ).toContain("at least 32 bytes");
  });

  it("accepts a secret of exactly 32 bytes and counts bytes, not characters", () => {
    const secret = randomSecret().slice(0, 32);
    expect(Buffer.byteLength(secret)).toBe(32);
    expect(loadConfig(testEnv({ BETTER_AUTH_SECRET: secret })).authSecret).toBe(secret);
    // 16 two-byte characters are 32 bytes but only 16 characters; they must pass the length rule.
    expect(isRepetitive("éèêëàâäîïôöùûüçœ")).toBe(false);
  });

  it.each([
    ["one repeated character", "a".repeat(40)],
    ["a short repeated unit", "abcd".repeat(10)],
    ["few distinct characters", "abababababcabababababcababab0101010101"],
  ])("refuses a repetitive secret: %s", (_label, secret) => {
    expect(isRepetitive(secret)).toBe(true);
    expect(refusal(testEnv({ BETTER_AUTH_SECRET: secret })).issues.join()).toContain("repetitive");
  });

  it("never prints the secret or a database password in an error", () => {
    const secret = "passwordpasswordpasswordpassword"; // 32 bytes, repetitive: refused
    const error = refusal(
      testEnv({
        BETTER_AUTH_SECRET: secret,
        DATABASE_URL: "not a url but has hunter2-pass",
        AUTH_DATABASE_URL: "postgres://a:b@@@",
        PORT: "abc-hunter2-port",
        TRUST_PROXY: "hunter2-hops",
        LOG_LEVEL: "hunter2-level",
        SIGNUP_MODE: "hunter2-mode",
        BASE_URL: "hunter2-base",
        TRUSTED_ORIGINS: "hunter2-origin",
      }),
    );
    const text = `${error.message}\n${error.issues.join("\n")}\n${String(error.stack)}`;
    expect(text).not.toContain(secret);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("b@@@");
    // it does say which variables are wrong
    for (const name of [
      "DATABASE_URL",
      "PORT",
      "TRUST_PROXY",
      "LOG_LEVEL",
      "SIGNUP_MODE",
      "BASE_URL",
    ]) {
      expect(text).toContain(name);
    }
  });

  it("refuses database URLs that are not postgres URLs", () => {
    expect(refusal(testEnv({ DATABASE_URL: "mysql://u:p@h/db" })).issues.join()).toContain(
      "DATABASE_URL",
    );
    expect(refusal(testEnv({ AUTH_DATABASE_URL: undefined })).issues.join()).toContain(
      "AUTH_DATABASE_URL",
    );
  });

  it("reads TRUST_PROXY as a hop count, 0 or unset meaning off", () => {
    expect(loadConfig(testEnv({ TRUST_PROXY: "1" })).trustProxy).toBe(1);
    expect(loadConfig(testEnv({ TRUST_PROXY: "0" })).trustProxy).toBe(false);
    expect(loadConfig(testEnv({ TRUST_PROXY: "" })).trustProxy).toBe(false);
    expect(refusal(testEnv({ TRUST_PROXY: "true" })).issues.join()).toContain("TRUST_PROXY");
    expect(refusal(testEnv({ TRUST_PROXY: "-1" })).issues.join()).toContain("TRUST_PROXY");
  });

  it("PROXY_SHARED_SECRET is optional; in production it must be 32 bytes and not repetitive, and no message echoes it", () => {
    expect(loadConfig(testEnv()).proxySecret).toBeUndefined();
    expect(loadConfig(testEnv({ PROXY_SHARED_SECRET: "" })).proxySecret).toBeUndefined();
    const good = randomSecret();
    expect(loadConfig(testEnv({ PROXY_SHARED_SECRET: good })).proxySecret).toBe(good);
    // Outside production any text is accepted (local development and tests).
    expect(loadConfig(testEnv({ PROXY_SHARED_SECRET: "short" })).proxySecret).toBe("short");
    const production = {
      PS_ENV: "production",
      SIGNUP_MODE: "invitation",
      BASE_URL: "https://api.example.test",
    };
    expect(loadConfig(testEnv({ ...production, PROXY_SHARED_SECRET: good })).proxySecret).toBe(
      good,
    );
    expect(loadConfig(testEnv({ ...production })).proxySecret).toBeUndefined();
    for (const weak of ["short-secret", "ab".repeat(40), "a".repeat(40)]) {
      const error = refusal(testEnv({ ...production, PROXY_SHARED_SECRET: weak }));
      expect(error.issues.join()).toContain("PROXY_SHARED_SECRET");
      expect(error.message).not.toContain(weak);
    }
  });

  it("validates PORT and LOG_LEVEL", () => {
    expect(loadConfig(testEnv({ PORT: "8080", LOG_LEVEL: "debug" }))).toMatchObject({
      port: 8080,
      logLevel: "debug",
    });
    expect(refusal(testEnv({ PORT: "0" })).issues.join()).toContain("PORT");
    expect(refusal(testEnv({ PORT: "70000" })).issues.join()).toContain("PORT");
    expect(refusal(testEnv({ LOG_LEVEL: "verbose" })).issues.join()).toContain("LOG_LEVEL");
  });

  it("returns a frozen object", () => {
    const config = loadConfig(testEnv());
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.trustedOrigins)).toBe(true);
  });
});
