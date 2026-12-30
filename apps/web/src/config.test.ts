import { describe, expect, it } from "vitest";
import { isRepetitive, loadWebConfig, parseClientIpSource, WebConfigError } from "./config";
import { randomSecret } from "./test-support/fake-upstream";

function refusal(env: Record<string, string | undefined>): WebConfigError {
  try {
    loadWebConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(WebConfigError);
    return error as WebConfigError;
  }
  throw new Error("expected loadWebConfig to throw");
}

const production = (overrides: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "production",
  API_BASE_URL: "https://api.example.test",
  WEB_ORIGIN: "https://app.example.test",
  CLIENT_IP_SOURCE: "header:x-edge-client",
  PROXY_SHARED_SECRET: randomSecret(),
  ...overrides,
});

describe("loadWebConfig", () => {
  it("has local defaults outside production, and no secret", () => {
    expect(loadWebConfig({})).toEqual({
      env: "development",
      apiBaseUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      clientIpSource: { kind: "socket" },
      proxySecret: undefined,
    });
  });

  it("reads a complete production environment", () => {
    const env = production();
    const config = loadWebConfig(env);
    expect(config).toMatchObject({
      env: "production",
      apiBaseUrl: "https://api.example.test",
      webOrigin: "https://app.example.test",
      clientIpSource: { kind: "header", name: "x-edge-client" },
      proxySecret: env.PROXY_SHARED_SECRET,
    });
  });

  it.each(["API_BASE_URL", "WEB_ORIGIN", "CLIENT_IP_SOURCE", "PROXY_SHARED_SECRET"])(
    "production refuses to start without %s (unset or blank)",
    (name) => {
      for (const value of [undefined, "", "   "]) {
        const error = refusal(production({ [name]: value }));
        expect(error.issues).toEqual([`${name} is required in production`]);
      }
    },
  );

  it("a built app is strict by default (NODE_ENV=production), and PS_ENV=development relaxes it for local runs", () => {
    expect(() => loadWebConfig({ NODE_ENV: "production" })).toThrow(WebConfigError);
    expect(loadWebConfig({ NODE_ENV: "production", PS_ENV: "development" }).env).toBe(
      "development",
    );
    // ...and PS_ENV=production is strict whatever NODE_ENV says.
    expect(() => loadWebConfig({ NODE_ENV: "development", PS_ENV: "production" })).toThrow(
      WebConfigError,
    );
  });

  it("requires https for both addresses in production, and a bare origin everywhere", () => {
    expect(refusal(production({ API_BASE_URL: "http://api.example.test" })).issues).toEqual([
      "API_BASE_URL must be https in production",
    ]);
    expect(refusal(production({ WEB_ORIGIN: "http://app.example.test" })).issues).toEqual([
      "WEB_ORIGIN must be https in production",
    ]);
    for (const bad of [
      "https://app.example.test/",
      "https://app.example.test/path",
      "https://app.example.test?x=1",
      "https://user:pw@app.example.test",
      "app.example.test",
      "ftp://app.example.test",
      "https://*.example.test",
      "*",
    ]) {
      expect(refusal({ WEB_ORIGIN: bad }).issues.join(), bad).toContain("WEB_ORIGIN");
      expect(refusal({ API_BASE_URL: bad }).issues.join(), bad).toContain("API_BASE_URL");
    }
  });

  it("the secret must be 32 bytes and not repetitive in production, and no message echoes a value", () => {
    for (const weak of ["short", "ab".repeat(40), "a".repeat(40), randomSecret().slice(0, 20)]) {
      const error = refusal(production({ PROXY_SHARED_SECRET: weak }));
      expect(error.issues).toHaveLength(1);
      expect(error.message).not.toContain(weak);
    }
    // Outside production any value is accepted (local development), and it is optional.
    expect(loadWebConfig({ PROXY_SHARED_SECRET: "short" }).proxySecret).toBe("short");
  });

  it("no message echoes any bad input", () => {
    const secretish = randomSecret();
    const error = refusal({
      API_BASE_URL: `https://${secretish}.example.test/path`,
      WEB_ORIGIN: `ftp://${secretish}`,
      CLIENT_IP_SOURCE: `header:${secretish}`,
      PS_ENV: secretish,
    });
    expect(error.message).not.toContain(secretish);
  });

  it("CLIENT_IP_SOURCE is `socket` or a plain header name that is not a credential or one of ours", () => {
    expect(parseClientIpSource("socket")).toEqual({ kind: "socket" });
    expect(parseClientIpSource("header:X-Edge-Client")).toEqual({
      kind: "header",
      name: "x-edge-client",
    });
    for (const bad of [
      "",
      "header:",
      "header:a b",
      "header:cookie",
      "header:Authorization",
      "header:x-ps-client-ip",
      "header:x-ps-socket-ip",
      "header:origin",
      "header:host",
      "header:" + "a".repeat(65),
      "SOCKET",
      "socket ",
      "headers:x",
    ]) {
      expect(parseClientIpSource(bad), bad).toBeNull();
    }
  });

  it("isRepetitive", () => {
    expect(isRepetitive("a".repeat(40))).toBe(true);
    expect(isRepetitive("abcdefghij".repeat(4))).toBe(true);
    expect(isRepetitive(randomSecret())).toBe(false);
  });
});
